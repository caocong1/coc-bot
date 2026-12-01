"""Trusted, per-run transports. This module never runs task supplied code.

Only framed ACP bytes and scoped control requests cross the Windows broker.
Model credentials stay in this outer process, outside the guest PID/mount ns.
"""
import base64
import errno
import gzip
import http.client
import http.server
import json
import os
import socket
import socketserver
import ssl
import subprocess
import pathlib
import threading
import time
import urllib.parse
import uuid
import zlib


class ModelTransportError(Exception):
    def __init__(self, curl_exit=None):
        super().__init__('model transport did not complete')
        self.curl_exit = curl_exit


def missing_wsl_interpreter():
    """A live WSL interop server, but the shared kernel registration was lost."""
    try:
        root = pathlib.Path('/proc/sys/fs/binfmt_misc')
        return (pathlib.Path('/init').is_file()
                and pathlib.Path(os.environ.get('WSL_INTEROP', '/nonexistent')).is_socket()
                and (root / 'status').read_text().strip() == 'enabled'
                and not list(root.glob('WSLInterop*')))
    except OSError:
        return False


class NativeCurl:
    """Fixed Windows network adapter, outside the guest; no shell or user argv."""
    def __init__(self, server, method, url, headers, body, proxy):
        binary = pathlib.Path('/mnt/c/Windows/System32/curl.exe')
        if not binary.is_file():
            raise ValueError('Windows HTTPS adapter unavailable')
        remaining = max(0.001, server.deadline - time.monotonic())
        args = [str(binary), '-q', '--silent', '--show-error', '--no-buffer', '--include', '--suppress-connect-headers',
                '--connect-timeout', '15', '--max-time', f'{remaining:.3f}', '--speed-limit', '1', '--speed-time', '90',
                '--request', method, '--proxy', proxy or '']
        for key, value in headers.items():
            if '\r' in value or '\n' in value:
                raise ValueError('invalid model header')
            if key.lower() not in ['content-length', 'connection', 'accept-encoding', 'expect']:
                args += ['--header', key + ': ' + value]
        args += ['--header', 'Expect:']
        if method == 'POST':
            args += ['--data-binary', '@-']
        args += ['--url', url]
        self.server = server
        pipes = dict(stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            self.process = subprocess.Popen(args, **pipes)
        except OSError as error:
            if error.errno != errno.ENOEXEC or not missing_wsl_interpreter():
                raise
            # Same fixed trusted executable and argv, through WSL's own interpreter.
            # Do not alter global binfmt registrations or grant the guest a launcher.
            self.process = subprocess.Popen(['/init', *args], **pipes)
        server.children.add(self.process)
        self.process.stdin.write(body)
        self.process.stdin.close()
        self.stream = self.process.stdout
        while True:
            line = self.stream.readline(32769)
            if not line.startswith(b'HTTP/'):
                self.close()
                raise ValueError('model HTTPS adapter returned no status')
            self.status = int(line.split(b' ', 2)[1])
            self.headers = []
            size = 0
            while True:
                line = self.stream.readline(32769)
                size += len(line)
                if size > 32768 or not line:
                    self.close()
                    raise ValueError('model HTTPS headers exceeded limit')
                if line in [b'\r\n', b'\n']:
                    break
                name, value = line.decode('iso-8859-1').split(':', 1)
                self.headers.append((name, value.strip()))
            if self.status >= 200:
                break

    def getheaders(self):
        return self.headers

    def read1(self, size):
        data = self.stream.read1(size)
        if not data:
            code = self.process.wait(timeout=5)
            if code != 0:
                raise ModelTransportError(code)
        return data

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        self.server.children.discard(self.process)
        self.stream.close()


class Frames:
    def __init__(self, stream, enabled=True):
        self.stream = stream
        self.lock = threading.Lock()
        self.pending = {}
        self.enabled = enabled

    def send(self, channel, **values):
        if not self.enabled:
            return
        with self.lock:
            self.stream.write((json.dumps({"channel": channel, **values}) + "\n").encode())
            self.stream.flush()

    def call(self, request, channel='control'):
        key = str(uuid.uuid4())
        event, result = threading.Event(), {}
        self.pending[(channel, key)] = (event, result)
        try:
            self.send(channel, id=key, request=request)
            # Chat speech has its own <=900s deadline and is cancelled by the active host turn.
            # Keep the ordinary task-control budget unchanged.
            wait_seconds = 960 if request.get('_scope') == 'chat' else 180
            if not event.wait(wait_seconds):
                raise TimeoutError("control request expired")
            if "error" in result:
                raise ValueError(str(result["error"])[:500])
            return result.get("result")
        finally:
            self.pending.pop((channel, key), None)

    def reply(self, message):
        channel = 'credential' if message.get('channel') == 'credential_result' else 'control'
        row = self.pending.get((channel, message.get("id")))
        if row:
            row[1].update(message)
            row[0].set()

    def close(self):
        for event, result in list(self.pending.values()):
            result["error"] = "run terminated"
            event.set()


class UnixHttp(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class ControlHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if not self.server.slots.acquire(False):
            self.send_error(429, 'control concurrency exceeded')
            return
        try:
            with self.server.counter_lock:
                self.server.calls += 1
                if self.server.calls > 400:
                    raise ValueError('control call budget exceeded')
            length = int(self.headers.get("Content-Length", "0"))
            if self.path != "/" or not 0 < length <= 256 * 1024:
                raise ValueError("invalid control request")
            result = self.server.frames.call(json.loads(self.rfile.read(length)))
            data = json.dumps(result).encode()
            # Match the broker's bounded image/control response budget (base64 included).
            if len(data) > 16 * 1024**2:
                raise ValueError("control response too large")
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception:
            self.send_error(502, "scoped control request failed")
        finally:
            self.server.slots.release()


MAX_MODEL_BODY_BYTES = 48 * 1024**2


def decode_model_gzip(data, limit):
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    decoded = decoder.decompress(data, limit + 1)
    if len(decoded) > limit or not decoder.eof or decoder.unused_data:
        raise ValueError("invalid or oversized model gzip payload")
    return decoded


def replace_connect_credentials(body, encoding, placeholder, secret, limit=MAX_MODEL_BODY_BYTES):
    """Replace the run-scoped credential inside Connect request envelopes."""
    result = bytearray()
    offset, decoded_bytes = 0, 0
    while offset < len(body):
        header_end = offset + 5
        if header_end > len(body):
            raise ValueError("truncated model Connect header")
        flag = body[offset]
        end = header_end + int.from_bytes(body[offset + 1:header_end], "big")
        if end > len(body) or flag not in (0, 1):
            raise ValueError("invalid model Connect frame")
        payload = body[header_end:end]
        if flag:
            if encoding != "gzip":
                raise ValueError("unsupported model Connect compression")
            payload = decode_model_gzip(payload, limit - decoded_bytes)
        decoded_bytes += len(payload)
        if decoded_bytes > limit:
            raise ValueError("model Connect request too large")
        payload = payload.replace(placeholder, secret)
        if flag:
            payload = gzip.compress(payload, compresslevel=3)
        if len(result) + 5 + len(payload) > limit:
            raise ValueError("encoded model Connect request too large")
        result.append(flag)
        result.extend(len(payload).to_bytes(4, "big"))
        result.extend(payload)
        offset = end
    return bytes(result)


class ModelHandler(http.server.BaseHTTPRequestHandler):
    # HTTP/1.1 supports streamed model responses; connection is closed per call.
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.forward()

    def do_POST(self):
        self.forward()

    def forward(self):
        remote = None
        response_started = False
        started = time.monotonic()
        route, path = '', ''
        stage = 'validate'
        try:
            if not self.server.slots.acquire(False):
                raise ValueError("model gateway concurrency exceeded")
            try:
                parsed = urllib.parse.urlsplit(self.path)
                route, separator, path = parsed.path.lstrip("/").partition("/")
                settings = self.server.routes.get(route)
                if not settings or not separator or parsed.fragment or ".." in path.split("/"):
                    raise ValueError("model route denied")
                if time.monotonic() >= self.server.deadline:
                    raise ValueError("model lease expired")
                with self.server.counter_lock:
                    self.server.calls += 1
                    if self.server.calls > self.server.max_calls:
                        raise ValueError("model request budget exceeded")
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 <= length <= MAX_MODEL_BODY_BYTES or self.headers.get("Transfer-Encoding"):
                    raise ValueError("model request too large")
                body = self.rfile.read(length)
                headers = {k: v for k, v in self.headers.items() if k.lower() not in
                           ["host", "connection", "content-length", "proxy-authorization", "authorization", "cookie", "chatgpt-account-id"]}
                if route == "codex":
                    if getattr(self.server, 'judge', False):
                        if path != 'responses' or self.command != 'POST':
                            raise ValueError('judge endpoint denied')
                        request = json.loads(body)
                        if request.get('tools') != [] or request.get('tool_choice') != 'none':
                            raise ValueError('judge tools denied')
                    stage = 'credential'
                    settings = {**settings, **self.server.frames.call({}, 'credential')}
                    if path not in ["responses", "responses/compact", "models", "images/generations", "images/edits"]:
                        raise ValueError("Codex endpoint denied")
                    headers["Authorization"] = "Bearer " + settings["token"]
                    if settings.get("accountId"):
                        headers["ChatGPT-Account-Id"] = settings["accountId"]
                else:
                    allowed = {
                        'exa.seat_management_pb.SeatManagementService/GetCliTeamSettings',
                        'exa.seat_management_pb.SeatManagementService/GetUserStatus',
                        'exa.api_server_pb.ApiServerService/GetCliModelConfigs',
                        'exa.api_server_pb.ApiServerService/GetChatMessage',
                        'exa.api_server_pb.ApiServerService/GetWebSearchResults',
                    }
                    suppressed = {
                        'exa.api_server_pb.ApiServerService/GetAccountManagedPlugins',
                        'exa.product_analytics_pb.ProductAnalyticsService/BatchRecordAnalyticsEvents',
                        'exa.api_server_pb.ApiServerService/RecordTrajectorySegmentEvents',
                    }
                    if path in suppressed:
                        self.send_response(200)
                        self.send_header('Content-Type', 'application/proto')
                        self.send_header('Content-Length', '0')
                        self.end_headers()
                        return
                    if route != 'windsurf' or path not in allowed:
                        raise ValueError('non-model account endpoint denied')
                    # A same-length placeholder also preserves protobuf field lengths.
                    placeholder, secret = settings["placeholder"], settings["token"]
                    encoded = self.headers.get("Content-Encoding", "").lower() == "gzip"
                    if encoded:
                        body = decode_model_gzip(body, MAX_MODEL_BODY_BYTES)
                    media_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
                    if media_type == "application/connect+proto":
                        encoding = self.headers.get("Connect-Content-Encoding", "").strip().lower()
                        body = replace_connect_credentials(body, encoding, placeholder.encode(), secret.encode())
                    else:
                        body = body.replace(placeholder.encode(), secret.encode())
                    if encoded:
                        body = gzip.compress(body)
                    headers = {k: v.replace(placeholder, secret) for k, v in headers.items()}
                    original_auth = self.headers.get("Authorization")
                    if original_auth:
                        headers["Authorization"] = original_auth.replace(placeholder, secret)
                headers["Content-Length"] = str(len(body))
                headers["Connection"] = "close"
                headers['Accept-Encoding'] = 'identity'
                headers['Connect-Accept-Encoding'] = 'identity'
                target = urllib.parse.urlsplit(settings["base"])
                self.server.frames.send('audit', event={'kind': 'model_request_start', 'engine': route, 'path': path})
                # Host, TLS identity and address are operator-controlled, never URL input.
                request_path = target.path.rstrip("/") + "/" + path + ("?" + parsed.query if parsed.query else "")
                stage = 'upstream_open'
                if settings.get('windowsHttps'):
                    remote = NativeCurl(self.server, self.command, target.scheme + '://' + target.netloc + request_path, headers, body, settings.get('proxy'))
                    response = remote
                else:
                    connection = self.server.public_socket(target.hostname, 443)
                    # public_socket's connect timeout is not a model response timeout.
                    connection.settimeout(min(90, max(0.001, self.server.deadline - time.monotonic())))
                    remote = http.client.HTTPSConnection(target.hostname, timeout=90)
                    remote.sock = ssl.create_default_context().wrap_socket(connection, server_hostname=target.hostname)
                    remote.request(self.command, request_path, body=body, headers=headers)
                    response = remote.getresponse()
                self.server.frames.send("audit", event={"kind": "model_request", "engine": route, "path": path,
                                                       "status": response.status, "requestBytes": len(body)})
                self.send_response(response.status)
                for name, value in response.getheaders():
                    if name.lower() not in ["connection", "transfer-encoding", "content-length", "set-cookie", "content-encoding"]:
                        self.send_header(name, value.replace(settings["token"], "[redacted]"))
                self.send_header("Connection", "close")
                self.end_headers()
                response_started = True
                stage = 'upstream_read'
                total = 0
                encoding = dict((k.lower(), v) for k, v in response.getheaders()).get('content-encoding', 'identity')
                if encoding not in ['identity', 'gzip']:
                    raise ValueError('unsupported model content encoding')
                decoder = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == 'gzip' else None
                pending = b''
                secret_bytes = settings['token'].encode()
                replacement = settings.get('placeholder', '[model-credential]').encode()
                while True:
                    data = response.read1(65536)
                    if not data:
                        break
                    if decoder:
                        data = decoder.decompress(data, 64 * 1024**2 + 1 - total)
                    total += len(data)
                    if total > 64 * 1024**2:
                        raise ValueError("model response exceeded limit")
                    pending = (pending + data).replace(secret_bytes, replacement)
                    cut = max(0, len(pending) - len(secret_bytes) + 1)
                    self.wfile.write(pending[:cut])
                    pending = pending[cut:]
                    self.wfile.flush()
                self.wfile.write(pending.replace(secret_bytes, replacement))
                self.wfile.flush()
                self.close_connection = True
                self.server.frames.send('audit', event={'kind': 'model_request_complete', 'engine': route, 'path': path,
                                                       'status': response.status, 'responseBytes': total,
                                                       'elapsedMs': round((time.monotonic() - started) * 1000)})
            finally:
                self.server.slots.release()
        except Exception as error:
            self.server.frames.send('audit', event={'kind': 'model_transport_error', 'engine': route, 'path': path,
                                                   'type': type(error).__name__, 'errno': getattr(error, 'errno', None),
                                                   'stage': stage, 'curlExit': getattr(error, 'curl_exit', None),
                                                   'responseStarted': response_started,
                                                   'elapsedMs': round((time.monotonic() - started) * 1000)})
            # Never include requests, headers or credentials in diagnostics.
            self.close_connection = True
            try:
                # A second HTTP response would corrupt an already-started Connect/SSE stream.
                if not response_started:
                    self.send_error(502, "model gateway unavailable")
            except OSError:
                pass
        finally:
            if remote:
                remote.close()


def start_transports(control, frames, config, public_socket):
    result = []
    for filename, handler in [("control.sock", ControlHandler), ("model.sock", ModelHandler)]:
        server = UnixHttp(str(control / filename), handler)
        server.frames = frames
        server.slots = threading.BoundedSemaphore(8)
        server.counter_lock = threading.Lock()
        server.calls = 0
        if filename == "model.sock":
            server.public_socket = public_socket
            server.routes = config.get("modelRoutes", {})
            server.judge = config.get('role') == 'judge'
            server.children = set()
            server.slots = threading.BoundedSemaphore(8)
            server.counter_lock = threading.Lock()
            server.calls = 0
            server.max_calls = 1 if server.judge else 600
            server.deadline = time.monotonic() + min(config.get("timeoutMs", 1800000), 7200000) / 1000
        threading.Thread(target=server.serve_forever, daemon=True).start()
        result.append(server)
    return result
