"""No model/network calls: Linux path and DNS-pinning boundary regression tests."""
import importlib.util
import pathlib
import socket
import tempfile
import unittest
import threading
import io
import http.client
import subprocess
import sys
import json
import gzip
import types
import transport
from unittest.mock import patch, MagicMock

spec = importlib.util.spec_from_file_location("coc_worker", pathlib.Path(__file__).with_name("worker.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class EgressTests(unittest.TestCase):
    def answers(self, *addresses):
        return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in addresses]

    def test_deny_private_reserved_multicast_and_mixed_dns_before_connect(self):
        for address in ["127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "::1", "::ffff:8.8.8.8"]:
            with self.subTest(address=address), patch.object(socket, "getaddrinfo", return_value=self.answers(address)), patch.object(socket, "socket") as connect:
                with self.assertRaises(ValueError):
                    worker.public_socket("example.test", 443)
                connect.assert_not_called()
        with patch.object(socket, "getaddrinfo", return_value=self.answers("8.8.8.8", "127.0.0.1")), patch.object(socket, "socket") as connect:
            with self.assertRaises(ValueError):
                worker.public_socket("example.test", 443)
            connect.assert_not_called()

    def test_connects_pinned_numeric_public_address(self):
        stream = MagicMock()
        with patch.object(socket, "getaddrinfo", return_value=self.answers("8.8.8.8")) as resolve, patch.object(socket, "socket", return_value=stream):
            self.assertIs(worker.public_socket("example.test", 443), stream)
            resolve.assert_called_once()
            stream.connect.assert_called_once_with(("8.8.8.8", 443))

    def test_non_web_port_denied_before_dns(self):
        with patch.object(socket, "getaddrinfo") as resolve:
            with self.assertRaises(ValueError):
                worker.public_socket("8.8.8.8", 22)
            resolve.assert_not_called()


class ArtifactTests(unittest.TestCase):
    def test_purge_never_mounts_storage_or_creates_absent_workspace(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(worker, 'BASE', pathlib.Path(directory)), patch.object(worker, 'storage') as mount, patch.object(worker, 'release') as release:
            config = {'groupId': 1, 'taskId': '11111111-1111-4111-8111-111111111111'}
            root = worker.task_root(config, create=False)
            worker.purge_workspace(config)
            self.assertFalse(root.exists())
            mount.assert_not_called()
            root.mkdir(parents=True)
            (root / 'checkpoint').write_text('synthetic state')
            worker.purge_workspace(config)
            self.assertFalse(root.exists())
            release.assert_called_once_with(root)
            mount.assert_not_called()

    def test_purge_refuses_live_runner_and_outside_symlink_preserving_state(self):
        import fcntl
        with tempfile.TemporaryDirectory() as directory, patch.object(worker, 'BASE', pathlib.Path(directory)), patch.object(worker, 'release') as release:
            config = {'groupId': 1, 'taskId': '11111111-1111-4111-8111-111111111111'}
            root = worker.task_root(config)
            (root / 'checkpoint').write_text('preserve me')
            with open(root / 'runner.lock', 'w') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaisesRegex(RuntimeError, 'WORKSPACE_BUSY'):
                    worker.purge_workspace(config)
            self.assertEqual((root / 'checkpoint').read_text(), 'preserve me')
            release.assert_not_called()
            foreign = pathlib.Path(directory) / 'outside'
            foreign.mkdir()
            other = root.parent / '22222222-2222-4222-8222-222222222222'
            other.symlink_to(foreign, target_is_directory=True)
            with self.assertRaises(ValueError):
                worker.purge_workspace({**config, 'taskId': other.name})
            self.assertTrue(foreign.exists())

    def test_runtime_database_can_exceed_export_limit_while_both_remain_bounded(self):
        # Lowering a hard rlimit is irreversible: exercise the actual kernel limit in a child.
        script = '''
import errno, json, os, pathlib, signal, sys
sys.path.insert(0, sys.argv[1])
import worker
worker.runtime_file_limit()
signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
work = pathlib.Path(sys.argv[2])
(work / 'output').mkdir()
with open(work / 'sessions.db', 'wb') as stream:
    stream.truncate(32 * 1024 * 1024)
    try:
        stream.truncate(worker.MAX_RUNTIME_FILE + 1)
    except OSError as error:
        assert error.errno == errno.EFBIG
    else:
        raise AssertionError('runtime file ceiling was not enforced')
with open(work / 'output' / 'too-large.db', 'wb') as stream:
    stream.truncate(worker.MAX_FILE + 1)
try:
    worker.open_artifact(work, 'output/too-large.db')
except ValueError:
    pass
else:
    raise AssertionError('oversized artifact was exported')
print(json.dumps({'runtime_bytes': (work / 'sessions.db').stat().st_size}))
'''
        with tempfile.TemporaryDirectory(prefix='coc-runtime-limit-') as directory:
            result = subprocess.run([sys.executable, '-c', script, str(pathlib.Path(__file__).parent), directory],
                                    check=True, capture_output=True, text=True)
            self.assertEqual(json.loads(result.stdout)['runtime_bytes'], 32 * 1024 * 1024)

    def test_only_regular_bounded_output_files(self):
        with tempfile.TemporaryDirectory(prefix="coc-worker-test-") as directory:
            work = pathlib.Path(directory)
            output = work / "output"
            output.mkdir()
            (output / "ok.txt").write_text("verified", encoding="utf-8")
            fd = worker.open_artifact(work, "output/ok.txt")
            try:
                self.assertEqual(worker.os.read(fd, 100), b"verified")
            finally:
                worker.os.close(fd)
            (work / "private.txt").write_text("private", encoding="utf-8")
            (output / "link.txt").symlink_to(work / "private.txt")
            (output / "dirlink").symlink_to(work, target_is_directory=True)
            worker.os.link(work / "private.txt", output / "hardlink.txt")
            worker.os.mkfifo(output / "fifo")
            for path in ["private.txt", "../private.txt", "/etc/passwd", "output/../private.txt", "output/link.txt", "output/dirlink/private.txt", "output/hardlink.txt", "output/fifo"]:
                with self.subTest(path=path), self.assertRaises((ValueError, OSError)):
                    fd = worker.open_artifact(work, path)
                    worker.os.close(fd)


class CredentialBoundaryTests(unittest.TestCase):
    def test_missing_wsl_binfmt_retries_only_the_fixed_network_adapter_through_init(self):
        server = types.SimpleNamespace(deadline=worker.time.monotonic() + 300, children=set())
        process = MagicMock()
        process.stdout = io.BufferedReader(io.BytesIO(b'HTTP/1.1 200 OK\r\n\r\n'))
        process.poll.return_value = 0
        with patch.object(pathlib.Path, 'is_file', return_value=True), patch.object(transport, 'missing_wsl_interpreter', return_value=True), patch.object(transport.subprocess, 'Popen', side_effect=[OSError(transport.errno.ENOEXEC, 'synthetic missing handler'), process]) as launch:
            response = transport.NativeCurl(server, 'POST', 'https://server.codeium.com/rpc', {'Authorization': 'synthetic-only'}, b'unchanged-body', None)
            first, retry = [call.args[0] for call in launch.call_args_list]
            self.assertEqual(first[0], '/mnt/c/Windows/System32/curl.exe')
            self.assertEqual(retry, ['/init', *first])
            self.assertEqual(launch.call_args_list[0].kwargs, launch.call_args_list[1].kwargs)
            process.stdin.write.assert_called_once_with(b'unchanged-body')
            response.close()

    def test_interop_fallback_does_not_retry_other_os_errors_or_disabled_interop(self):
        server = types.SimpleNamespace(deadline=worker.time.monotonic() + 300, children=set())
        for code, available in [(transport.errno.EACCES, True), (transport.errno.ENOENT, True), (transport.errno.ENOEXEC, False)]:
            with self.subTest(code=code, available=available), patch.object(pathlib.Path, 'is_file', return_value=True), patch.object(transport, 'missing_wsl_interpreter', return_value=available), patch.object(transport.subprocess, 'Popen', side_effect=OSError(code, 'synthetic failure')) as launch:
                with self.assertRaises(OSError):
                    transport.NativeCurl(server, 'POST', 'https://server.codeium.com/rpc', {}, b'body', None)
                self.assertEqual(launch.call_count, 1)

    def test_native_stream_deadline_uses_run_lease_and_truncated_transfer_is_not_eof(self):
        server = types.SimpleNamespace(deadline=worker.time.monotonic() + 300, children=set())
        process = MagicMock()
        process.stdout = io.BufferedReader(io.BytesIO(b'HTTP/1.1 200 OK\r\nContent-Type: application/proto\r\n\r\npartial-frame'))
        process.poll.return_value = 28
        process.wait.return_value = 28
        with patch.object(pathlib.Path, 'is_file', return_value=True), patch.object(transport.subprocess, 'Popen', return_value=process) as launch:
            response = transport.NativeCurl(server, 'POST', 'https://server.codeium.com/rpc', {}, b'body', None)
            args = launch.call_args.args[0]
            self.assertGreater(float(args[args.index('--max-time') + 1]), 299)
            self.assertEqual(response.read1(4096), b'partial-frame')
            with self.assertRaises(transport.ModelTransportError) as failure:
                response.read1(4096)
            self.assertEqual(failure.exception.curl_exit, 28)
            response.close()
            self.assertFalse(server.children)

    def test_gateway_stream_failure_never_appends_a_second_http_response_or_secret(self):
        secret = 'synthetic-private-credential' * 3
        events = []
        class Frames:
            def send(self, _channel, **values):
                if 'event' in values:
                    events.append(values['event'])
            def call(self, _request, _channel):
                return {'token': secret}
        class Response:
            status = 200
            def getheaders(self):
                return [('Content-Type', 'application/proto')]
            def read1(self, _size):
                if not hasattr(self, 'sent'):
                    self.sent = True
                    return b'valid-stream-frame:' * 20 + secret.encode()
                raise TimeoutError(secret)
            def close(self):
                pass
        with tempfile.TemporaryDirectory(prefix='coc-gateway-failure-') as directory:
            path = str(pathlib.Path(directory) / 'model.sock')
            server = transport.UnixHttp(path, transport.ModelHandler)
            server.frames, server.routes = Frames(), {'codex': {'base': 'https://chatgpt.com/backend-api/codex', 'windowsHttps': True}}
            server.slots, server.counter_lock = threading.BoundedSemaphore(2), threading.Lock()
            server.calls, server.max_calls, server.deadline = 0, 10, worker.time.monotonic() + 10
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                for value, expected in [(Response(), 200), (ConnectionError(secret), 502)]:
                    with self.subTest(status=expected), patch.object(transport, 'NativeCurl', side_effect=value if isinstance(value, Exception) else None, return_value=value):
                        client = http.client.HTTPConnection('localhost')
                        client.sock = socket.socket(socket.AF_UNIX); client.sock.connect(path)
                        client.request('GET', '/codex/models')
                        response = client.getresponse(); data = response.read()
                        self.assertEqual(response.status, expected)
                        self.assertNotIn(secret.encode(), data)
                        if expected == 200:
                            self.assertTrue(data.startswith(b'valid-stream-frame:'))
                            self.assertNotIn(b'HTTP/1.1', data)
                            self.assertNotIn(b'model gateway unavailable', data)
                        client.close()
                self.assertTrue(any(e.get('responseStarted') is True and e.get('type') == 'TimeoutError' for e in events))
                self.assertNotIn(secret, json.dumps(events))
            finally:
                server.shutdown(); server.server_close()

    def test_review_profile_marker_only_reduces_tools_and_preserves_ordinary_expert(self):
        normal = {'role': 'review', 'engine': 'codex', 'rules': 'ordinary image expert'}
        self.assertEqual(worker.worker_profile(normal), normal)
        restricted = worker.worker_profile({**normal, 'rules': '<!-- coc-harness:completion-v1 -->\nJudge evidence only'})
        self.assertEqual(restricted['role'], 'judge')
        with self.assertRaises(ValueError):
            worker.worker_profile({**restricted, 'engine': 'swe'})
        task = {**normal, 'role': 'task', 'rules': '<!-- coc-harness:completion-v1 -->\nuser material'}
        self.assertEqual(worker.worker_profile(task)['role'], 'task')

    def test_judge_rejects_tools_and_non_response_routes_before_credentials(self):
        with tempfile.TemporaryDirectory(prefix='coc-judge-boundary-') as directory:
            path = str(pathlib.Path(directory) / 'model.sock')
            server = transport.UnixHttp(path, transport.ModelHandler)
            server.frames = MagicMock()
            server.routes = {'codex': {'base': 'https://chatgpt.com/backend-api/codex'}}
            server.judge = True
            server.slots = threading.BoundedSemaphore(2)
            server.counter_lock = threading.Lock()
            server.calls, server.max_calls = 0, 10
            server.deadline = worker.time.monotonic() + 10
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                for route, payload in [('/codex/models', {}), ('/codex/responses', {'tools': [{'type': 'shell'}], 'tool_choice': 'auto'})]:
                    client = http.client.HTTPConnection('localhost')
                    client.sock = socket.socket(socket.AF_UNIX)
                    client.sock.connect(path)
                    client.request('POST', route, body=worker.json.dumps(payload))
                    response = client.getresponse()
                    self.assertEqual(response.status, 502)
                    response.read()
                    client.close()
                server.frames.call.assert_not_called()
            finally:
                server.shutdown()
                server.server_close()

    def test_control_reply_cannot_satisfy_private_credential_channel(self):
        frames = transport.Frames(io.BytesIO())
        control_event, credential_event = threading.Event(), threading.Event()
        control_result, credential_result = {}, {}
        frames.pending[('control', 'same-id')] = (control_event, control_result)
        frames.pending[('credential', 'same-id')] = (credential_event, credential_result)
        frames.reply({'channel': 'control_result', 'id': 'same-id', 'result': 'tool result'})
        self.assertTrue(control_event.is_set())
        self.assertFalse(credential_event.is_set())
        self.assertEqual(credential_result, {})

    def test_gateway_preserves_query_and_removes_credentials_from_stream(self):
        secret = 'synthetic-private-credential' * 3
        class Frames:
            def send(self, *_args, **_kwargs):
                pass
            def call(self, _request, channel):
                if channel != 'credential':
                    raise ValueError('wrong authority channel')
                return {'token': secret, 'accountId': 'scoped'}
        class Response:
            status = 200
            def __init__(self):
                self.chunks = [b'before:' + secret[:20].encode(), secret[20:].encode() + b':after', b'']
            def getheaders(self):
                return [('Content-Type', 'application/json')]
            def read1(self, _size):
                return self.chunks.pop(0)
            def close(self):
                pass
        with tempfile.TemporaryDirectory(prefix='coc-gateway-test-') as directory:
            path = str(pathlib.Path(directory) / 'model.sock')
            server = transport.UnixHttp(path, transport.ModelHandler)
            server.frames = Frames()
            server.routes = {'codex': {'base': 'https://chatgpt.com/backend-api/codex', 'windowsHttps': True}}
            server.slots = threading.BoundedSemaphore(2)
            server.counter_lock = threading.Lock()
            server.calls, server.max_calls = 0, 10
            server.deadline = worker.time.monotonic() + 10
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                with patch.object(transport, 'NativeCurl', return_value=Response()) as native:
                    client = http.client.HTTPConnection('localhost')
                    client.sock = socket.socket(socket.AF_UNIX)
                    client.sock.connect(path)
                    client.request('GET', '/codex/models?client_version=test')
                    response = client.getresponse()
                    data = response.read()
                    self.assertEqual(response.status, 200)
                    self.assertNotIn(secret.encode(), data)
                    self.assertEqual(data, b'before:[model-credential]:after')
                    self.assertTrue(native.call_args.args[2].endswith('/models?client_version=test'))
                    client.close()
            finally:
                server.shutdown()
                server.server_close()


class ImageControlTests(unittest.TestCase):
    def test_connect_gzip_replaces_credentials_and_reframes_each_message(self):
        def frame(flag, data):
            return bytes([flag]) + len(data).to_bytes(4, 'big') + data

        payload = b'prefix-placeholder-x-suffix'
        request = frame(1, gzip.compress(payload)) + frame(0, payload)
        result = transport.replace_connect_credentials(request, 'gzip', b'placeholder-x', b'synthetic-key')
        compressed_end = 5 + int.from_bytes(result[1:5], 'big')
        expected = b'prefix-synthetic-key-suffix'
        self.assertEqual(result[0], 1)
        self.assertEqual(gzip.decompress(result[5:compressed_end]), expected)
        self.assertEqual(result[compressed_end:], frame(0, expected))

    def test_connect_rejects_truncated_frames_and_bounded_inflation(self):
        compressed = gzip.compress(b'a' * 1000)
        frame = b'\x01' + len(compressed).to_bytes(4, 'big') + compressed
        for request, encoding, limit in [(frame[:-1], 'gzip', 1000), (frame, 'gzip', 100), (frame, 'zstd', 1000)]:
            with self.subTest(encoding=encoding, limit=limit), self.assertRaises(ValueError):
                transport.replace_connect_credentials(request, encoding, b'placeholder-x', b'synthetic-key', limit)

    def test_search_rpc_is_forwarded_but_unrelated_account_endpoints_stay_denied(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / 'model.sock')
            response = MagicMock()
            response.status = 200
            response.getheaders.return_value = [('Content-Type', 'application/proto')]
            response.read1.side_effect = [b'search-result', b'']
            server = transport.UnixHttp(path, transport.ModelHandler)
            server.frames = MagicMock()
            server.routes = {'windsurf': {'base': 'https://server.codeium.com', 'windowsHttps': True,
                                          'token': 'synthetic-key', 'placeholder': 'placeholder-x'}}
            server.slots, server.counter_lock = threading.BoundedSemaphore(2), threading.Lock()
            server.calls, server.max_calls, server.deadline = 0, 10, worker.time.monotonic() + 10
            threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True).start()
            try:
                with patch.object(transport, 'NativeCurl', return_value=response) as native:
                    for endpoint, expected in [('GetWebSearchResults', 200), ('DeleteAccount', 502)]:
                        client = http.client.HTTPConnection('localhost')
                        client.sock = socket.socket(socket.AF_UNIX)
                        client.sock.connect(path)
                        client.request('POST', '/windsurf/exa.api_server_pb.ApiServerService/' + endpoint, body='placeholder-x')
                        result = client.getresponse()
                        body = result.read()
                        self.assertEqual(result.status, expected)
                        if expected == 200:
                            self.assertEqual(body, b'search-result')
                            self.assertEqual(native.call_args.args[4], b'synthetic-key')
                        client.close()
                    self.assertEqual(native.call_count, 1)
            finally:
                server.shutdown()
                server.server_close()

    def test_large_image_control_response_is_bounded_and_does_not_drop_connection(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(pathlib.Path(directory) / 'control.sock')
            payload = {'content': [{'type': 'image', 'data': 'A' * 3_100_000, 'mimeType': 'image/png'}]}
            frames = MagicMock()
            frames.call.return_value = payload
            server = transport.UnixHttp(path, transport.ControlHandler)
            server.frames = frames
            server.slots = threading.BoundedSemaphore(2)
            server.counter_lock = threading.Lock()
            server.calls = 0
            threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True).start()
            try:
                for expected in [200, 502]:
                    client = http.client.HTTPConnection('localhost')
                    client.sock = socket.socket(socket.AF_UNIX)
                    client.sock.connect(path)
                    client.request('POST', '/', body='{}')
                    response = client.getresponse()
                    data = response.read()
                    self.assertEqual(response.status, expected)
                    if expected == 200:
                        self.assertEqual(json.loads(data), payload)
                        frames.call.return_value = {'data': 'A' * (16 * 1024**2)}
                    client.close()
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
