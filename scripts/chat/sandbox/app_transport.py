"""Dedicated application ingress. No model or bot control socket is mounted."""
import hmac
import socket
import socketserver
import threading
import uuid


class Threads(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True


class Ingress(socketserver.BaseRequestHandler):
    def handle(self):
        target = None
        try:
            self.request.settimeout(15)
            data = b''
            while b'\r\n\r\n' not in data:
                chunk = self.request.recv(4096)
                if not chunk or len(data) + len(chunk) > 32768:
                    return
                data += chunk
            head, tail = data.split(b'\r\n\r\n', 1)
            lines = head.split(b'\r\n')
            auth = [x.split(b':', 1)[1].strip() for x in lines[1:] if x.lower().startswith(b'x-harness-ingress:')]
            if len(auth) != 1 or not hmac.compare_digest(auth[0], self.server.key.encode()):
                self.request.sendall(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
                return
            target = socket.socket(socket.AF_UNIX)
            target.settimeout(5)
            target.connect(self.server.socket_path)
            headers = [x for x in lines[1:] if not x.lower().startswith(b'x-harness-ingress:')]
            target.sendall(lines[0] + b'\r\n' + b'\r\n'.join(headers) + b'\r\n\r\n' + tail)
            self.server.relay(self.request, target)
        except OSError:
            pass
        finally:
            if target:
                target.close()


def start_ingress(directory, relay):
    directory.mkdir(mode=0o700)
    server = Threads(('127.0.0.1', 0), Ingress)
    server.key = uuid.uuid4().hex + uuid.uuid4().hex
    server.socket_path = str(directory / 'app.sock')
    server.relay = relay
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class GuestIngress(socketserver.BaseRequestHandler):
    def handle(self):
        upstream = socket.socket()
        try:
            upstream.settimeout(5)
            upstream.connect(('127.0.0.1', self.server.port))
            self.server.relay(self.request, upstream)
        except OSError:
            pass
        finally:
            upstream.close()


class GuestUnix(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def start_guest_ingress(port, relay):
    server = GuestUnix('/run/app-ingress/app.sock', GuestIngress)
    server.port = port
    server.relay = relay
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
