"""Trusted local runner. No user shell is executed outside bubblewrap.

The first stdin line is an operator-validated JSON launch request. Later bytes
are ACP stdin. stdout is only the child's ACP stream in run mode.
"""
import argparse
import base64
import fcntl
import hashlib
import http.client
import ipaddress
import json
import os
import pathlib
import resource
import select
import shutil
import signal
import socket
import socketserver
import sqlite3
import stat
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
from transport import Frames, start_transports
from app_transport import start_ingress, start_guest_ingress
from storage import storage, release, runner_lock, LIMIT
from maintenance import maintain

BASE = pathlib.Path.home() / ".local/share/coc-bot-sandbox"
DEFAULT_DEVIN_MODEL = "swe-2-1"
MAX_FILE = 20 * 1024 * 1024
MAX_RUNTIME_FILE = 8 * 1024**3


def runtime_file_limit():
    # CLI databases/WALs are internal state; artifact export has its own smaller limit.
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_RUNTIME_FILE, MAX_RUNTIME_FILE))


def probe_runtime_file_limit():
    descriptor, path = tempfile.mkstemp(prefix='.state-limit-probe-', dir='/workspace')
    try:
        os.ftruncate(descriptor, 600 * 1024 * 1024)
        return (os.fstat(descriptor).st_size > 512 * 1024 * 1024
                and resource.getrlimit(resource.RLIMIT_FSIZE) == (MAX_RUNTIME_FILE, MAX_RUNTIME_FILE))
    finally:
        os.close(descriptor)
        os.unlink(path)


def valid_id(value):
    return str(uuid.UUID(str(value)))


def task_root(config, create=True):
    group = int(config["groupId"])
    if group <= 0:
        raise ValueError("invalid group")
    task = valid_id(config["taskId"])
    root = BASE / "tasks" / str(group) / task
    for directory in [BASE, BASE / "tasks", root.parent, root]:
        if directory.is_symlink():
            raise ValueError("unsafe task directory")
        if create:
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        if directory.resolve() != directory:
            raise ValueError("unsafe task directory")
    return root


def paths(config, *, runner_locked=False):
    root = task_root(config)
    disk = storage(root, runner_locked=runner_locked)
    work = disk / "workspace"
    home = disk / "home"
    for directory in [work, home]:
        if directory.is_symlink():
            raise ValueError("unsafe workspace")
        directory.mkdir(exist_ok=True, mode=0o700)
    return root, work, home


def purge_workspace(config):
    # Never create/mount a filesystem merely to purge a failed startup.
    root = task_root(config, create=False)
    if not root.exists():
        return
    with open(root / 'runner.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('WORKSPACE_BUSY: worker is still exiting; retry purge') from None
        release(root)
        shutil.rmtree(root)


def file_path(work, value):
    path = pathlib.PurePosixPath(str(value))
    if path.is_absolute() or ".." in path.parts or not path.parts or path.parts[0] != "output":
        raise ValueError("only output/ artifacts are readable")
    target = work.joinpath(*path.parts)
    for parent in [target, *target.parents]:
        if parent == work:
            break
        if parent.is_symlink():
            raise ValueError("symlink artifacts are not allowed")
    if not target.is_file() or target.stat().st_nlink != 1 or target.stat().st_size > MAX_FILE:
        raise ValueError("artifact is not a bounded regular file")
    return target


def open_artifact(work, value):
    parts = pathlib.PurePosixPath(str(value)).parts
    if not parts or parts[0] != "output" or ".." in parts or pathlib.PurePosixPath(str(value)).is_absolute():
        raise ValueError("invalid artifact path")
    descriptor = os.open(work, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts[:-1]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = next_fd
        result = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor)
        info = os.fstat(result)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_FILE:
            os.close(result)
            raise ValueError("unsafe artifact")
        return result
    finally:
        os.close(descriptor)


DOH_CACHE = {}
DOH_LOCK = threading.Lock()


def public_ip(value):
    address = ipaddress.ip_address(value)
    if (not address.is_global or address.is_multicast or address.is_reserved
            or address.is_unspecified or getattr(address, "ipv4_mapped", None) is not None):
        raise ValueError("private/reserved network denied")
    return address


def direct_public_socket(host, port):
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    # Reject mixed public/private answers, IPv4-mapped IPv6, metadata and LAN.
    for entry in addresses:
        public_ip(entry[4][0])
    if not addresses:
        raise ValueError("destination not found")
    last = None
    for family, kind, proto, _, destination in addresses:
        connection = socket.socket(family, kind, proto)
        connection.settimeout(20)
        try:
            connection.connect(destination)  # Pinned address; no second DNS lookup.
            return connection
        except OSError as error:
            last = error
            connection.close()
    raise last or ValueError("connection failed")


def doh_public_addresses(host):
    """Validate the upstream destination without trusting poisoned local DNS."""
    try:
        return [public_ip(host)]
    except ValueError:
        if ':' in host or host.replace('.', '').isdigit():
            raise
    cached = DOH_CACHE.get(host)
    if cached and cached[0] > time.monotonic():
        return cached[1]
    answers, ttls = [], []
    for record_type in ['A', 'AAAA']:
        # The domestic DoH bootstrap is itself certificate-checked and pinned by the OS TCP connection.
        connection = http.client.HTTPSConnection('doh.pub', 443, timeout=8)
        try:
            connection.sock = ssl.create_default_context().wrap_socket(direct_public_socket('doh.pub', 443), server_hostname='doh.pub')
            connection.request('GET', '/dns-query?' + urllib.parse.urlencode({'name': host, 'type': record_type}),
                               headers={'Accept': 'application/dns-json', 'Connection': 'close'})
            response = connection.getresponse()
            raw = response.read(65537)
            if response.status != 200 or len(raw) > 65536:
                raise ValueError("trusted DNS lookup failed")
            payload = json.loads(raw)
            if payload.get('Status') != 0:
                raise ValueError("destination not found")
            for answer in payload.get('Answer', []):
                if answer.get('type') in [1, 28]:
                    answers.append(public_ip(answer['data']))
                    ttls.append(max(1, min(int(answer.get('TTL', 60)), 300)))
        finally:
            connection.close()
    if not answers:
        raise ValueError("destination has no public address")
    result = [str(address) for address in answers]
    with DOH_LOCK:
        DOH_CACHE[host] = (time.monotonic() + min(ttls or [60]), result)
    return result


def recv_exact(connection, size):
    data = b''
    while len(data) < size:
        chunk = connection.recv(size - len(data))
        if not chunk:
            raise OSError("upstream proxy closed connection")
        data += chunk
    return data


def upstream_socks_socket(host, port, proxy):
    parsed = urllib.parse.urlsplit(proxy)
    if (parsed.scheme != 'socks5' or parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment
            or parsed.hostname not in ['127.0.0.1', 'localhost', '::1']):
        raise ValueError("worker egress must be an unauthenticated loopback socks5 URL")
    connection = socket.create_connection((parsed.hostname, parsed.port or 1080), 10)
    try:
        connection.sendall(b'\x05\x01\x00')
        if recv_exact(connection, 2) != b'\x05\x00':
            raise OSError("upstream socks authentication denied")
        try:
            address = ipaddress.ip_address(host)
            encoded = (b'\x01' + address.packed) if address.version == 4 else (b'\x04' + address.packed)
        except ValueError:
            hostname = host.encode('idna')
            if len(hostname) > 255:
                raise ValueError("destination hostname too long")
            encoded = b'\x03' + bytes([len(hostname)]) + hostname
        connection.sendall(b'\x05\x01\x00' + encoded + port.to_bytes(2, 'big'))
        reply = recv_exact(connection, 4)
        if reply[0] != 5 or reply[1] != 0:
            raise OSError("upstream socks destination denied")
        if reply[3] == 1:
            recv_exact(connection, 4)
        elif reply[3] == 4:
            recv_exact(connection, 16)
        elif reply[3] == 3:
            recv_exact(connection, recv_exact(connection, 1)[0])
        else:
            raise OSError("invalid upstream socks response")
        recv_exact(connection, 2)
        connection.settimeout(20)
        return connection
    except Exception:
        connection.close()
        raise


def public_socket(host, port):
    if port not in [80, 443] or not host or len(host) > 253:
        raise ValueError("destination is not allowed")
    proxy = os.environ.get('COC_WORKER_EGRESS_PROXY', '').strip()
    if proxy:
        doh_public_addresses(host)  # Validation only; the upstream still receives the original hostname for its routing rules.
        return upstream_socks_socket(host, port, proxy)
    return direct_public_socket(host, port)


def relay(a, b):
    a.settimeout(None)
    b.settimeout(None)
    while True:
        ready, _, _ = select.select([a, b], [], [], 120)
        if not ready:
            return
        for source in ready:
            data = source.recv(65536)
            if not data:
                return
            (b if source is a else a).sendall(data)


class ProxyHandler(socketserver.BaseRequestHandler):
    def handle(self):
        if not self.server.slots.acquire(False):
            return
        upstream = None
        try:
            self.request.settimeout(15)
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = self.request.recv(4096)
                data += chunk
                if not chunk or len(data) > 32768:
                    raise ValueError("invalid proxy headers")
            head, tail = data.split(b"\r\n\r\n", 1)
            lines = head.decode("iso-8859-1").split("\r\n")
            method, target, version = lines[0].split(" ", 2)
            if method == "CONNECT":
                parsed = urllib.parse.urlsplit("//" + target)
                host, port = parsed.hostname, parsed.port or 443
                if parsed.username or parsed.password or parsed.path:
                    raise ValueError("invalid CONNECT target")
                upstream = public_socket(host, port)
                self.request.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            else:
                parsed = urllib.parse.urlsplit(target)
                if parsed.scheme != "http" or parsed.username or parsed.password or parsed.fragment:
                    raise ValueError("invalid HTTP proxy target")
                host, port = parsed.hostname, parsed.port or 80
                if host == 'model.agent.invalid' and port == 80:
                    upstream = socket.socket(socket.AF_UNIX)
                    upstream.connect(self.server.model_socket)
                else:
                    upstream = public_socket(host, port)
                path = urllib.parse.urlunsplit(("", "", parsed.path or "/", parsed.query, ""))
                headers = [line for line in lines[1:] if line.split(":", 1)[0].lower() not in ["host", "proxy-authorization", "proxy-connection", "connection"]]
                headers += ["Host: " + parsed.netloc, "Connection: close"]
                upstream.sendall((method + " " + path + " " + version + "\r\n" + "\r\n".join(headers) + "\r\n\r\n").encode("iso-8859-1"))
            if tail:
                upstream.sendall(tail)
            relay(self.request, upstream)
        except (OSError, ValueError):
            try:
                self.request.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            except OSError:
                pass
        finally:
            if upstream:
                upstream.close()
            self.server.slots.release()


class UnixProxy(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    def __init__(self, path):
        self.slots = threading.BoundedSemaphore(64)
        super().__init__(path, ProxyHandler)


class GuestRelay(socketserver.BaseRequestHandler):
    def handle(self):
        upstream = socket.socket(socket.AF_UNIX)
        try:
            upstream.connect(self.server.unix_path)
            relay(self.request, upstream)
        finally:
            upstream.close()


class GuestServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True


def inside():
    proxy = GuestServer(("127.0.0.1", 18901), GuestRelay)
    proxy.unix_path = "/run/egress.sock"
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    with open("/run/job.json", encoding="utf-8") as stream:
        job = json.load(stream)
    if job.get('app'):
        start_guest_ingress(job['app']['port'], relay)
    else:
        model = GuestServer(("127.0.0.1", 18903), GuestRelay)
        model.unix_path = "/run/model.sock"
        threading.Thread(target=model.serve_forever, daemon=True).start()
    # CLI session databases/WALs are runtime state, not deliverables. A 20MiB process-wide
    # limit kills healthy long-lived agents with SIGXFSZ as soon as sessions.db grows.
    # Exported artifacts still use MAX_FILE; the filesystem retains its 10GiB hard quota.
    runtime_file_limit()
    if job.get("probe"):
        time.sleep(0.5)  # Keep the scope alive while the trusted parent checks limits.
        try:
            connection = socket.create_connection(("1.1.1.1", 443), 1)
            connection.close()
            direct_denied = False
        except OSError:
            direct_denied = True
        try:
            with open("/workspace/AGENTS.md", "a") as stream:
                stream.write("probe")
            rules_readonly = False
        except OSError:
            rules_readonly = True
        try:
            with open('/opt/agent-skills/catalog.json', 'a') as stream:
                stream.write('probe')
            extensions_readonly = False
        except OSError:
            extensions_readonly = True
        print(json.dumps({"host_mount_absent": not os.path.exists("/mnt/c"),
                          "host_home_absent": not os.path.exists(job["hostHome"]),
                          "direct_network_denied": direct_denied,
                          "private_proxy_denied": probe_private_proxy(),
                          "rules_readonly": rules_readonly,
                          "extensions_readonly": extensions_readonly,
                          "host_credentials_absent": not any(key in os.environ for key in ["ADMIN_SECRET", "NAPCAT_TOKEN", "DASHSCOPE_API_KEY", "DATABASE_PATH"]),
                          "bun_version": subprocess.check_output(["/opt/bun", "--version"], text=True).strip() if os.path.isfile("/opt/bun") else None,
                          "browser_available": os.path.isfile("/opt/browser-runtime/node_modules/playwright-core/index.mjs") and os.path.isfile("/opt/google/chrome/chrome"),
                          "credential_isolation": True,
                          "completion_judge_available": os.path.isfile('/opt/completion-judge.ts'),
                          "hard_disk_quota": LIMIT * 0.9 <= os.statvfs('/workspace').f_blocks * os.statvfs('/workspace').f_frsize <= LIMIT,
                          "disk_limit_bytes": LIMIT,
                          "runtime_state_large_file": probe_runtime_file_limit(),
                          "codex_available": job.get("codexAvailable", False),
                          "namespace": os.readlink("/proc/self/ns/mnt")}))
        return
    process = subprocess.Popen(job["command"], stdin=sys.stdin.buffer, stdout=sys.stdout.buffer, stderr=sys.stderr.buffer)
    sys.exit(process.wait())


def probe_private_proxy():
    connection = socket.create_connection(("127.0.0.1", 18901), 2)
    try:
        connection.sendall(b"CONNECT 127.0.0.1:3000 HTTP/1.1\r\nHost: 127.0.0.1:3000\r\n\r\n")
        return b"403" in connection.recv(1024).split(b"\r\n", 1)[0]
    finally:
        connection.close()


def import_input(config):
    root, work, _ = paths(config)
    item = config["input"]
    identifier = valid_id(item["id"])
    name = item["name"]
    if (not isinstance(name, str) or not name or len(name) > 200 or any(c in name for c in '/\\\0')
            or name in ['.', '..'] or not isinstance(item["size"], int) or not 0 <= item["size"] <= MAX_FILE):
        raise ValueError('invalid group input')
    directory = work.parent / 'inputs'
    if directory.is_symlink():
        raise ValueError('unsafe input directory')
    directory.mkdir(exist_ok=True, mode=0o700)
    with open(root / 'runner.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        url = item['url']
        data = None
        for _ in range(6):
            parsed = urllib.parse.urlsplit(url)
            if parsed.scheme not in ['https', 'http'] or parsed.username or parsed.password or parsed.fragment:
                raise ValueError('unsafe download URL')
            port = parsed.port or (443 if parsed.scheme == 'https' else 80)
            connection = public_socket(parsed.hostname, port)
            remote = http.client.HTTPConnection(parsed.hostname, port, timeout=20)
            try:
                remote.sock = ssl.create_default_context().wrap_socket(connection, server_hostname=parsed.hostname) if parsed.scheme == 'https' else connection
                remote.request('GET', urllib.parse.urlunsplit(('', '', parsed.path or '/', parsed.query, '')), headers={'Connection': 'close'})
                response = remote.getresponse()
                if response.status in [301, 302, 303, 307, 308]:
                    url = urllib.parse.urljoin(url, response.getheader('Location', ''))
                    continue
                if response.status != 200:
                    raise ValueError('group file download failed')
                data = response.read(MAX_FILE + 1)
                if len(data) > MAX_FILE or len(data) != item['size']:
                    raise ValueError('group file size changed or exceeded limit')
                break
            finally:
                remote.close()
        if data is None:
            raise ValueError('too many download redirects')
        target = directory / (identifier + '--' + name)
        if target.exists():
            if target.is_symlink() or target.read_bytes() != data:
                raise ValueError('immutable group input changed')
        else:
            with open(target, 'xb') as stream:
                stream.write(data)
            target.chmod(0o400)
        print(json.dumps({'id': identifier, 'path': 'input/' + target.name, 'name': name, 'size': len(data),
                          'sha256': hashlib.sha256(data).hexdigest(), 'userId': item['userId']}))


def worker_profile(config):
    # Host-owned runtime metadata, not user-message intent classification. This can only remove tools.
    marker = '<!-- coc-harness:completion-v1 -->\n'
    if config.get('role') == 'judge' or (config.get('role') == 'review' and config.get('rules', '').startswith(marker)):
        if config.get('engine') != 'codex':
            raise ValueError('completion profile requires Codex model transport')
        return {**config, 'role': 'judge'}
    return config


def housekeep(root, home):
    try:
        report = maintain(root, home)
        if report:
            usage = os.statvfs(home)
            report['diskGiB'] = round((root / 'storage.ext4').stat().st_size / 1024**3, 1)
            report['freeGiB'] = round(usage.f_bavail * usage.f_frsize / 1024**3, 1)
            print('INFO sandbox maintenance: ' + json.dumps(report), file=sys.stderr)
    except (OSError, ValueError, sqlite3.Error) as error:
        print('WARN sandbox maintenance: ' + type(error).__name__, file=sys.stderr)


def launch(config, probe=False, browser_probe=False, browser_fetch=False):
    root = task_root(config, create=False)
    probe_created = (probe or browser_probe or browser_fetch) and not root.exists()
    root = task_root(config)
    # Hold the same lock across resize, housekeeping, the entire process tree
    # and shutdown. Artifact reads cannot resize an active mounted filesystem.
    with runner_lock(root):
        return launch_locked(config, probe, browser_probe, browser_fetch, probe_created)


def launch_locked(config, probe, browser_probe, browser_fetch, probe_created):
    config = worker_profile(config)
    framed = config.get('wireVersion', 1) == 2
    if config.get('apiKey') and not config.get('modelRoutes'):
        secret = config['apiKey']
        placeholder = uuid.uuid4().hex * ((len(secret) + 31) // 32)
        config['modelRoutes'] = {name: {'token': secret, 'placeholder': placeholder[:len(secret)], 'base': base}
                               for name, base in [('windsurf', 'https://server.codeium.com'), ('devin', 'https://api.devin.ai')]}
    run_id = valid_id(config["runId"])
    diagnostic = probe or browser_probe or browser_fetch
    root, work, home = paths(config, runner_locked=True)
    if not diagnostic:
        housekeep(root, home)
    inputs = work.parent / 'inputs'
    if inputs.is_symlink():
        raise ValueError('unsafe inputs')
    inputs.mkdir(exist_ok=True, mode=0o700)
    notes = work / 'notes'
    if notes.is_symlink():
        raise ValueError('unsafe note migration')
    for item in config.get('seed', []):
        parts = pathlib.PurePosixPath(item['path']).parts
        if len(parts) != 2 or parts[0] != 'notes' or '..' in parts[1] or len(item['text']) > 64000:
            raise ValueError('invalid note seed')
        notes.mkdir(exist_ok=True, mode=0o700)
        target = notes / parts[1]
        if not target.exists() and not target.is_symlink():
            with open(target, 'x', encoding='utf-8') as stream:
                stream.write(item['text'])
    app = config.get('app')
    binary = pathlib.Path(shutil.which("devin", path=str(pathlib.Path.home() / ".local/bin") + ":/usr/local/bin:/usr/bin:/bin") or "")
    if not app and not binary.is_file():
        raise ValueError("Devin CLI not installed in WSL")
    binary = binary.resolve()
    control = BASE / "runs" / run_id
    control.mkdir(parents=True, exist_ok=False, mode=0o700)
    # Permissions, instructions and CLI configuration are mounted read-only.
    (control / "AGENTS.md").write_text(config.get("rules", ""), encoding="utf-8")
    skills_dir = control / "skills"
    skills_dir.mkdir(mode=0o700)
    catalog = []
    extensions = config.get("extensions", [])
    if not isinstance(extensions, list) or len(extensions) > 16:
        raise ValueError("invalid operator extension catalog")
    for extension in extensions:
        skill_id, version, text = extension["id"], extension["version"], extension["text"]
        if (not isinstance(skill_id, str) or not skill_id or len(skill_id) > 40
                or any(c not in "abcdefghijklmnopqrstuvwxyz0123456789-" for c in skill_id)
                or not isinstance(text, str) or len(text.encode("utf-8")) > 32000
                or hashlib.sha256(text.encode("utf-8")).hexdigest() != extension["sha256"]):
            raise ValueError("invalid operator extension package")
        package = skills_dir / skill_id
        package.mkdir(mode=0o700)
        (package / "SKILL.md").write_text(text, encoding="utf-8")
        catalog.append({"id": skill_id, "version": version, "sha256": extension["sha256"],
                        "description": extension["description"], "path": "/opt/agent-skills/" + skill_id + "/SKILL.md"})
    (skills_dir / "catalog.json").write_text(json.dumps(catalog), encoding="utf-8")
    mcp_dir = control / 'mcp'
    mcp_dir.mkdir(mode=0o700)
    chat_role = config.get('role') == 'chat'
    server_name = 'qq_' + str(config['groupId']) if chat_role else 'harness'
    mcp_servers = {} if config.get('role') in ['review', 'judge'] or app else {
        server_name: {'command': '/opt/bun', 'args': ['/opt/harness-mcp.ts', 'chat' if chat_role else 'harness'], 'env': {}}}
    (mcp_dir / 'mcp_config.json').write_text(json.dumps({'mcpServers': mcp_servers}))
    # The native CLI also consults this file when resolving its deferred MCP tools.
    (home / '.config/devin').mkdir(parents=True, exist_ok=True)
    (home / '.config/devin/mcp_config.json').touch(exist_ok=True)
    agent_config = {"version": 1, "agent": {"model": config.get("model", DEFAULT_DEVIN_MODEL)}, "hooks": {},
                    "disabled_tools": ["ask_user_question"], "skip_workspace_trust": True,
                    "read_config_from": {"agents_standard": True, "cursor": False, "windsurf": False, "claude": False,
                                         "copilot": False, "opencode": False, "zed": False, "cloud": False},
                    "proxy": {"mode": "manual", "url": "http://127.0.0.1:18901", "no_proxy": None, "gzip": True}}
    (control / "devin.json").write_text(json.dumps(agent_config), encoding="utf-8")
    command = ["/opt/devin", "--config", "/run/devin.json", "--model", config.get("model", DEFAULT_DEVIN_MODEL), "acp"]
    if browser_probe:
        command = ["/opt/bun", "/opt/browser-smoke.ts"]
    if browser_fetch:
        url = config.get("browserFetchUrl")
        if not isinstance(url, str) or not url or len(url) > 4096:
            raise ValueError("invalid browser fetch URL")
        command = ["/opt/bun", "/opt/browser-fetch.ts", url]
    if config.get("engine") == "codex":
        command = ["/opt/bun", "/opt/codex-acp.ts"]
        # Synthetic, run-scoped login metadata enables native ChatGPT tools.
        # It has no authority outside the scoped credential gateway.
        encoded = lambda value: base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip('=')
        claims = {'exp': int(time.time()) + 7200, 'email': 'agent@invalid',
                  'https://api.openai.com/auth': {'chatgpt_account_id': 'run-scoped', 'chatgpt_plan_type': config.get('codexPlan', 'unknown')}}
        placeholder_jwt = encoded({'alg': 'none', 'typ': 'JWT'}) + '.' + encoded(claims) + '.placeholder'
        guest_auth = {'auth_mode': 'chatgpt', 'OPENAI_API_KEY': None, 'tokens': {'id_token': placeholder_jwt,
                      'access_token': placeholder_jwt, 'refresh_token': 'no-external-authority', 'account_id': 'run-scoped'},
                      'last_refresh': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}
        (control / 'codex-auth.json').write_text(json.dumps(guest_auth))
        (home / '.codex').mkdir(exist_ok=True)
        (home / '.codex/auth.json').touch(exist_ok=True)
    if config.get('role') == 'judge':
        command = ['/opt/bun', '/opt/completion-judge.ts']
    if app:
        source_config = {'groupId': config['groupId'], 'taskId': app['taskId']}
        source_root, source, _ = paths(source_config)
        total = 0
        with open(source_root / 'runner.lock', 'w') as source_lock:
            fcntl.flock(source_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for item in app['files']:
                relative = pathlib.PurePosixPath(item['path'])
                if relative.is_absolute() or '..' in relative.parts or not relative.parts or any(p.startswith('.') for p in relative.parts):
                    raise ValueError('unsafe application path')
                fd = open_artifact(source, 'output/' + (app.get('root', '') + '/' if app.get('root') else '') + relative.as_posix())
                try:
                    data = bytearray()
                    while len(data) <= MAX_FILE:
                        chunk = os.read(fd, min(65536, MAX_FILE + 1 - len(data)))
                        if not chunk:
                            break
                        data.extend(chunk)
                    total += len(data)
                    if len(data) > MAX_FILE or total > 64 * 1024**2 or hashlib.sha256(data).hexdigest() != item['sha256']:
                        raise ValueError('application source changed or exceeded limit')
                finally:
                    os.close(fd)
                target = work.joinpath(*relative.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with open(target, 'xb') as output:
                    output.write(data)
        entry = pathlib.PurePosixPath(app['entry'])
        if entry.is_absolute() or '..' in entry.parts or not work.joinpath(*entry.parts).is_file():
            raise ValueError('invalid application entry')
        state = work.parent / 'state'
        (work / 'AGENTS.md').touch(exist_ok=True)
        (work / 'data').mkdir(exist_ok=True)
        (work / 'input').mkdir(exist_ok=True)
        command = ['/opt/bun', '--no-env-file', '/workspace/' + entry.as_posix()] if app['runtime'] == 'bun' else ['/usr/bin/python3', '/workspace/' + entry.as_posix()]
    codex_manifest = None
    codex_binary = None
    codex_runtime = BASE / "runtime/codex"
    if config.get("engine") == "codex":
        codex_manifest = json.loads((codex_runtime / "manifest.json").read_text())
        codex_binary = (codex_runtime / codex_manifest["binary"]).resolve()
        if not codex_binary.is_relative_to(codex_runtime):
            raise ValueError("Codex runtime verification failed")
        with codex_binary.open("rb") as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != codex_manifest["sha256"]:
                raise ValueError("Codex runtime verification failed")
    (control / "job.json").write_text(json.dumps({"command": command, "probe": probe, "hostHome": str(pathlib.Path.home()),
                                                'app': {'port': app['port']} if app else None,
                                                "codexAvailable": (codex_runtime / "manifest.json").is_file(),
                                                "codexVersion": codex_manifest["version"] if codex_manifest else None,
                                                "role": config.get("role", "task"),
                                                "engine": config.get("engine", "swe"), "model": config.get("model", DEFAULT_DEVIN_MODEL)}), encoding="utf-8")
    proxy = UnixProxy(str(control / "proxy.sock"))
    proxy.model_socket = str(control / "model.sock")
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    frames = Frames(sys.stdout.buffer, framed)
    transports = start_transports(control, frames, config, public_socket)
    ingress = start_ingress(control / 'ingress', relay) if app else None
    arguments = ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", '--slice=coc-agent.slice', "--unit=coc-agent-" + run_id,
                 "--property=MemoryMax=" + str(config.get("memoryBytes", 4 * 1024**3)), "--property=MemorySwapMax=0",
                 "--property=TasksMax=512", "--property=CPUQuota=200%",
                 "/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
                 "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
                 "--symlink", "usr/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
                 "--dir", "/run", "--dir", "/etc", "--dir", "/etc/ssl", "--ro-bind", "/etc/ssl/certs", "/etc/ssl/certs",
                 "--bind", str(work), "/workspace", "--bind", str(home), "/home/agent",
                 "--ro-bind", str(binary), "/opt/devin", "--ro-bind", str(control / "AGENTS.md"), "/workspace/AGENTS.md",
                 "--ro-bind", str(control / "devin.json"), "/run/devin.json", "--ro-bind", str(control / "job.json"), "/run/job.json",
                 "--ro-bind", str(control / "proxy.sock"), "/run/egress.sock",
                 "--ro-bind", str(control / "model.sock"), "/run/model.sock",
                 "--ro-bind", str(control / "control.sock"), "/run/control.sock",
                 "--ro-bind", str(skills_dir), "/opt/agent-skills",
                 "--ro-bind", str(mcp_dir / 'mcp_config.json'), '/home/agent/.config/devin/mcp_config.json',
                 "--ro-bind", str(pathlib.Path(__file__).with_name("transport.py").resolve()), "/run/transport.py",
                 "--ro-bind", str(pathlib.Path(__file__).with_name("app_transport.py").resolve()), "/run/app_transport.py",
                 "--ro-bind", str(pathlib.Path(__file__).with_name("storage.py").resolve()), "/run/storage.py",
                 "--ro-bind", str(pathlib.Path(__file__).with_name("maintenance.py").resolve()), "/run/maintenance.py",
                 "--ro-bind", str(pathlib.Path(__file__).with_name("harness-mcp.ts").resolve()), "/opt/harness-mcp.ts",
                 "--ro-bind", str(pathlib.Path(__file__).with_name("completion-judge.ts").resolve()), "/opt/completion-judge.ts",
                 "--ro-bind", str(pathlib.Path(__file__).resolve()), "/run/worker.py", "--chdir", "/workspace"]
    if app:
        position = arguments.index('--bind')
        arguments[position] = '--ro-bind'
        # Application runtime has public egress but no model/control transport, skill or Devin access.
        for source_name, destination in [(str(binary), '/opt/devin'), (str(control / 'model.sock'), '/run/model.sock'),
                                        (str(control / 'control.sock'), '/run/control.sock'), (str(skills_dir), '/opt/agent-skills'),
                                        (str(pathlib.Path(__file__).with_name('harness-mcp.ts').resolve()), '/opt/harness-mcp.ts')]:
            index = arguments.index(source_name)
            del arguments[index - 1:index + 2]
        position = arguments.index('--chdir')
        arguments[position:position] = ['--bind', str(state), '/workspace/data', '--bind', str(control / 'ingress'), '/run/app-ingress']
    bun = BASE / "runtime/bun"
    if bun.is_file():
        arguments += ["--ro-bind", str(bun), "/opt/bun"]
    node = pathlib.Path.home() / ".local/bin/node"
    if node.is_file():
        arguments += ["--ro-bind", str(node.resolve()), "/opt/node"]
    if codex_binary:
        arguments += ["--ro-bind", str(codex_binary), "/opt/codex",
                      '--ro-bind', str(control / 'codex-auth.json'), '/home/agent/.codex/auth.json',
                      "--ro-bind", str(pathlib.Path(__file__).with_name("codex-acp.ts").resolve()), "/opt/codex-acp.ts",
                      "--ro-bind", str(pathlib.Path(__file__).with_name("codex-protocol.ts").resolve()), "/opt/codex-protocol.ts"]
    browser_runtime = BASE / "runtime/browser"
    chrome = pathlib.Path("/opt/google/chrome")
    if (browser_runtime / "manifest.json").is_file() and (chrome / "chrome").is_file():
        scripts = pathlib.Path(__file__).resolve().parent
        arguments += ["--ro-bind", str(browser_runtime), "/opt/browser-runtime", "--ro-bind", str(chrome), "/opt/google/chrome",
                      "--ro-bind", str(scripts / "browser.ts"), "/opt/agent-browser.ts", "--ro-bind", str(scripts / "browser"), "/opt/browser",
                      "--ro-bind", str(scripts / "browser-smoke.ts"), "/opt/browser-smoke.ts", "--ro-bind", str(scripts / "browser-fetch.ts"), "/opt/browser-fetch.ts"]
        if pathlib.Path("/etc/fonts").is_dir():
            arguments += ["--ro-bind", "/etc/fonts", "/etc/fonts"]
    arguments += ["--", "/usr/bin/python3", "/run/worker.py", "--inside"]
    inputs = work.parent / 'inputs'
    if inputs.exists():
        if inputs.is_symlink():
            raise ValueError('unsafe inputs')
        position = arguments.index('--chdir')
        arguments[position:position] = ['--ro-bind', str(inputs), '/workspace/input']
    safe_env = {"PATH": "/opt:/usr/bin:/bin", "HOME": "/home/agent", "TMPDIR": "/tmp", "LANG": "C.UTF-8",
                "HTTP_PROXY": "http://127.0.0.1:18901", "HTTPS_PROXY": "http://127.0.0.1:18901",
                "http_proxy": "http://127.0.0.1:18901", "https_proxy": "http://127.0.0.1:18901", "NO_PROXY": "127.0.0.1,localhost,::1"}
    # Scope inherits this explicit environment; never inherit the bot's .env.
    winds = config.get("modelRoutes", {}).get("windsurf")
    if winds:
        safe_env["WINDSURF_API_KEY"] = winds["placeholder"]
        safe_env["WINDSURF_API_SERVER_URL"] = "http://model.agent.invalid/windsurf"
        safe_env["DEVIN_API_URL"] = "http://model.agent.invalid/devin"
    if app:
        safe_env['PORT'] = str(app['port'])
        safe_env['HOST'] = '127.0.0.1'
        safe_env['APP_DATA_DIR'] = '/workspace/data'
    # systemd's user manager needs only its own transport variables outside bwrap.
    safe_env["XDG_RUNTIME_DIR"] = os.environ.get("XDG_RUNTIME_DIR", "/run/user/" + str(os.getuid()))
    safe_env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=" + safe_env["XDG_RUNTIME_DIR"] + "/bus"
    arguments[arguments.index("--cap-drop"):arguments.index("--cap-drop")] = ["--unsetenv", "XDG_RUNTIME_DIR", "--unsetenv", "DBUS_SESSION_BUS_ADDRESS"]
    process = None
    scope_stopped = False
    def stop(*_):
        nonlocal scope_stopped
        if process:
            try:
                stopped = subprocess.run(["/usr/bin/systemctl", "--user", "stop", "coc-agent-" + run_id + ".scope"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
                scope_stopped = stopped.returncode == 0
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                pass
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        process = subprocess.Popen(arguments, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr.buffer, env=safe_env)
        checked = False
        for _ in range(60):
            query = subprocess.run(["/usr/bin/systemctl", "--user", "show", "coc-agent-" + run_id + ".scope", "--property=ControlGroup", "--value"], capture_output=True, text=True)
            group = query.stdout.strip()
            if group.startswith("/") and ".." not in group.split("/"):
                directory = pathlib.Path("/sys/fs/cgroup") / group.lstrip("/")
                try:
                    memory = (directory / "memory.max").read_text().strip()
                    pids = (directory / "pids.max").read_text().strip()
                    cpu = (directory / "cpu.max").read_text().strip().split()
                    aggregate = directory.parent
                    aggregate_cpu = (aggregate / 'cpu.max').read_text().split()
                    checked = (memory == str(config.get("memoryBytes", 4 * 1024**3)) and pids == "512" and int(cpu[0]) == 2 * int(cpu[1])
                               and aggregate.name == 'coc-agent.slice' and (aggregate / 'memory.max').read_text().strip() == str(8 * 1024**3)
                               and (aggregate / 'pids.max').read_text().strip() == '4096' and int(aggregate_cpu[0]) == 4 * int(aggregate_cpu[1]))
                    if checked:
                        break
                except (OSError, ValueError):
                    pass
            time.sleep(0.01)
        if not checked:
            raise RuntimeError("cgroup memory/CPU/process limits were not verified")
        if ingress:
            frames.send('app_ready', port=ingress.server_address[1], key=ingress.key)
        def input_loop():
            try:
                buffer = b''
                while True:
                    data = os.read(sys.stdin.fileno(), 65536)
                    if not data:
                        break
                    buffer += data
                    # control_result can contain an image; ACP stdin itself stays chunked.
                    if len(buffer) > 16 * 1024**2:
                        break
                    while b'\n' in buffer:
                        raw, buffer = buffer.split(b'\n', 1)
                        if not framed:
                            process.stdin.write(raw + b'\n')
                            process.stdin.flush()
                            continue
                        message = json.loads(raw)
                        if message.get("channel") == "stdin" and isinstance(message.get("data"), str):
                            process.stdin.write(message["data"].encode())
                            process.stdin.flush()
                        elif message.get("channel") in ['control_result', 'credential_result']:
                            frames.reply(message)
            except (OSError, BrokenPipeError):
                pass
            finally:
                stop()
        if not diagnostic:
            threading.Thread(target=input_loop, daemon=True).start()
        deadline = time.monotonic() + min(int(config.get("timeoutMs", 1800000)), 86400000 if app else 7200000) / 1000
        def watchdog():
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    stop()
                    return
                time.sleep(1)
        threading.Thread(target=watchdog, daemon=True).start()
        while True:
            data = os.read(process.stdout.fileno(), 65536)
            if not data:
                break
            if diagnostic or not framed:
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            else:
                frames.send("stdout", data=base64.b64encode(data).decode("ascii"))
        code = process.wait()
        if code != 0:
            raise RuntimeError("isolated process failed (exit " + str(code) + ")")
    finally:
        stop()
        frames.close()
        if ingress:
            ingress.shutdown()
            ingress.server_close()
        for server in transports:
            for child in list(getattr(server, 'children', [])):
                if child.poll() is None:
                    child.kill()
            server.shutdown()
            server.server_close()
        proxy.shutdown()
        proxy.server_close()
        # Only transient, trusted control files are removed. Workspaces persist.
        if control.parent == BASE / "runs" and control.name == run_id:
            shutil.rmtree(control)
        if probe_created:
            release(root)
            shutil.rmtree(root)
        elif not diagnostic and scope_stopped and process and process.poll() is not None:
            housekeep(root, home)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--inside", action="store_true")
    parser.add_argument("--mode", choices=["run", "app", "probe", "browser-probe", "browser-fetch", "rules", "import", "copy", "list", "read", "cleanup", "purge"], default="run")
    args = parser.parse_args()
    if args.inside:
        inside()
        return
    raw = bytearray()
    while len(raw) <= 2 * 1024**2:
        byte = os.read(sys.stdin.fileno(), 1)
        if not byte or byte == b'\n':
            break
        raw.extend(byte)
    config = json.loads(raw)
    if args.mode == "probe":
        launch(config, True)
    elif args.mode == "browser-probe":
        launch(config, browser_probe=True)
    elif args.mode == "browser-fetch":
        launch(config, browser_fetch=True)
    elif args.mode in ['run', 'app']:
        launch(config)
    elif args.mode == "import":
        import_input(config)
    elif args.mode == 'rules':
        run_id = valid_id(config['runId'])
        text = config['rules']
        if not isinstance(text, str) or len(text) > 100000:
            raise ValueError('invalid administrative rules')
        target = BASE / 'runs' / run_id / 'AGENTS.md'
        if target.is_symlink() or not target.is_file():
            raise ValueError('run is no longer active')
        target.write_text(text, encoding='utf-8')
        print('{}')
    elif args.mode == "copy":
        if int(config['source']['groupId']) != int(config['groupId']):
            raise ValueError('cross-group copy denied')
        _, source, _ = paths(config['source'])
        descriptor = open_artifact(source, config['path'])
        try:
            data = os.read(descriptor, MAX_FILE + 1)
            if len(data) > MAX_FILE or hashlib.sha256(data).hexdigest() != config['sha256']:
                raise ValueError('child artifact changed')
        finally:
            os.close(descriptor)
        root, work, _ = paths(config)
        directory = work.parent / 'inputs'
        if directory.is_symlink():
            raise ValueError('unsafe inputs')
        directory.mkdir(exist_ok=True, mode=0o700)
        filename = config['source']['taskId'] + '--' + pathlib.PurePosixPath(config['path']).name
        target = directory / filename
        if target.exists():
            if target.is_symlink() or target.read_bytes() != data:
                raise ValueError('immutable child input changed')
        else:
            with open(target, 'xb') as stream:
                stream.write(data)
            target.chmod(0o400)
        print(json.dumps({'path': 'input/' + filename, 'size': len(data), 'sha256': config['sha256']}))
    elif args.mode in ["cleanup", "purge"]:
        run_id = valid_id(config["runId"])
        subprocess.run(["/usr/bin/systemctl", "--user", "stop", "coc-agent-" + run_id + ".scope"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        if args.mode == "purge":
            purge_workspace(config)
        print("{}")
    else:
        _, work, _ = paths(config)
        if args.mode == "read":
            descriptor = open_artifact(work, config["path"])
            try:
                stat = os.fstat(descriptor)
                if stat.st_size > MAX_FILE or stat.st_nlink != 1:
                    raise ValueError("unsafe artifact")
                chunks, size = [], 0
                while size <= MAX_FILE:
                    chunk = os.read(descriptor, min(65536, MAX_FILE + 1 - size))
                    if not chunk:
                        break
                    chunks.append(chunk)
                    size += len(chunk)
                data = b"".join(chunks)
                if len(data) > MAX_FILE:
                    raise ValueError("artifact too large")
                print(json.dumps({"data": base64.b64encode(data).decode("ascii")}))
            finally:
                os.close(descriptor)
        else:
            entries = []
            output = work / "output"
            if output.is_dir() and not output.is_symlink():
                for target in sorted(output.rglob("*")):
                    if len(entries) >= 65:
                        break
                    try:
                        path = target.relative_to(work).as_posix()
                        valid = file_path(work, path)
                        entries.append({"path": path, "name": valid.name, "size": valid.stat().st_size})
                    except (OSError, ValueError):
                        pass
            print(json.dumps(entries))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Exception types/paths only: never print the launch request or env.
        print("ERROR sandbox: " + str(error), file=sys.stderr)
        sys.exit(1)
