"""Trusted local runner. No user shell is executed outside bubblewrap.

The first stdin line is an operator-validated JSON launch request. Later bytes
are ACP stdin. stdout is only the child's ACP stream in run mode.
"""
import argparse
import base64
import fcntl
import hashlib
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
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid

BASE = pathlib.Path.home() / ".local/share/coc-bot-sandbox"
MAX_FILE = 20 * 1024 * 1024


def valid_id(value):
    return str(uuid.UUID(str(value)))


def paths(config):
    group = int(config["groupId"])
    if group <= 0:
        raise ValueError("invalid group")
    task = valid_id(config["taskId"])
    root = BASE / "tasks" / str(group) / task
    for directory in [BASE, BASE / "tasks", root.parent, root]:
        if directory.is_symlink():
            raise ValueError("unsafe task directory")
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        if directory.resolve() != directory:
            raise ValueError("unsafe task directory")
    work = root / "workspace"
    home = root / "home"
    for directory in [work, home]:
        if directory.is_symlink():
            raise ValueError("unsafe workspace")
        directory.mkdir(exist_ok=True, mode=0o700)
    return root, work, home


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


def public_socket(host, port):
    if port not in [80, 443] or not host or len(host) > 253:
        raise ValueError("destination is not allowed")
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    # Reject mixed public/private answers, IPv4-mapped IPv6, metadata and LAN.
    for entry in addresses:
        address = ipaddress.ip_address(entry[4][0])
        if (not address.is_global or address.is_multicast or address.is_reserved
                or address.is_unspecified or getattr(address, "ipv4_mapped", None) is not None):
            raise ValueError("private/reserved network denied")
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
            upstream.connect("/run/egress.sock")
            relay(self.request, upstream)
        finally:
            upstream.close()


class GuestServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True


def inside():
    proxy = GuestServer(("127.0.0.1", 18901), GuestRelay)
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    with open("/run/job.json", encoding="utf-8") as stream:
        job = json.load(stream)
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_FILE, MAX_FILE))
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


def launch(config, probe=False, browser_probe=False):
    run_id = valid_id(config["runId"])
    diagnostic = probe or browser_probe
    probe_created = diagnostic and not (BASE / "tasks" / str(int(config["groupId"])) / valid_id(config["taskId"])).exists()
    root, work, home = paths(config)
    lock = open(root / "runner.lock", "w")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    binary = pathlib.Path(shutil.which("devin", path=str(pathlib.Path.home() / ".local/bin") + ":/usr/local/bin:/usr/bin:/bin") or "")
    if not binary.is_file():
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
    agent_config = {"version": 1, "agent": {"model": config.get("model", "swe-2")}, "hooks": {},
                    "disabled_tools": ["ask_user_question"], "skip_workspace_trust": True,
                    "read_config_from": {"agents_standard": True, "cursor": False, "windsurf": False, "claude": False,
                                         "copilot": False, "opencode": False, "zed": False, "cloud": False},
                    "proxy": {"mode": "manual", "url": "http://127.0.0.1:18901", "no_proxy": None, "gzip": True}}
    (control / "devin.json").write_text(json.dumps(agent_config), encoding="utf-8")
    command = ["/opt/devin", "--config", "/run/devin.json", "--model", config.get("model", "swe-2"), "acp"]
    if browser_probe:
        command = ["/opt/bun", "/opt/browser-smoke.ts"]
    (control / "job.json").write_text(json.dumps({"command": command, "probe": probe, "hostHome": str(pathlib.Path.home())}), encoding="utf-8")
    proxy = UnixProxy(str(control / "proxy.sock"))
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    arguments = ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--unit=coc-agent-" + run_id,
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
                 "--ro-bind", str(skills_dir), "/opt/agent-skills",
                 "--ro-bind", str(pathlib.Path(__file__).resolve()), "/run/worker.py", "--chdir", "/workspace"]
    bun = BASE / "runtime/bun"
    if bun.is_file():
        arguments += ["--ro-bind", str(bun), "/opt/bun"]
    node = pathlib.Path.home() / ".local/bin/node"
    if node.is_file():
        arguments += ["--ro-bind", str(node.resolve()), "/opt/node"]
    browser_runtime = BASE / "runtime/browser"
    chrome = pathlib.Path("/opt/google/chrome")
    if (browser_runtime / "manifest.json").is_file() and (chrome / "chrome").is_file():
        scripts = pathlib.Path(__file__).resolve().parent
        arguments += ["--ro-bind", str(browser_runtime), "/opt/browser-runtime", "--ro-bind", str(chrome), "/opt/google/chrome",
                      "--ro-bind", str(scripts / "browser.ts"), "/opt/agent-browser.ts", "--ro-bind", str(scripts / "browser"), "/opt/browser",
                      "--ro-bind", str(scripts / "browser-smoke.ts"), "/opt/browser-smoke.ts"]
        if pathlib.Path("/etc/fonts").is_dir():
            arguments += ["--ro-bind", "/etc/fonts", "/etc/fonts"]
    arguments += ["--", "/usr/bin/python3", "/run/worker.py", "--inside"]
    safe_env = {"PATH": "/opt:/usr/bin:/bin", "HOME": "/home/agent", "TMPDIR": "/tmp", "LANG": "C.UTF-8",
                "HTTP_PROXY": "http://127.0.0.1:18901", "HTTPS_PROXY": "http://127.0.0.1:18901",
                "http_proxy": "http://127.0.0.1:18901", "https_proxy": "http://127.0.0.1:18901", "NO_PROXY": "127.0.0.1,localhost,::1"}
    # Scope inherits this explicit environment; never inherit the bot's .env.
    if config.get("apiKey"):
        safe_env["WINDSURF_API_KEY"] = config["apiKey"]
    # systemd's user manager needs only its own transport variables outside bwrap.
    safe_env["XDG_RUNTIME_DIR"] = os.environ.get("XDG_RUNTIME_DIR", "/run/user/" + str(os.getuid()))
    safe_env["DBUS_SESSION_BUS_ADDRESS"] = "unix:path=" + safe_env["XDG_RUNTIME_DIR"] + "/bus"
    arguments[arguments.index("--cap-drop"):arguments.index("--cap-drop")] = ["--unsetenv", "XDG_RUNTIME_DIR", "--unsetenv", "DBUS_SESSION_BUS_ADDRESS"]
    process = None
    def stop(*_):
        if process and process.poll() is None:
            try:
                subprocess.run(["/usr/bin/systemctl", "--user", "stop", "coc-agent-" + run_id + ".scope"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
                process.kill()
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
                    checked = memory == str(config.get("memoryBytes", 4 * 1024**3)) and pids == "512" and int(cpu[0]) == 2 * int(cpu[1])
                    if checked:
                        break
                except (OSError, ValueError):
                    pass
            time.sleep(0.01)
        if not checked:
            raise RuntimeError("cgroup memory/CPU/process limits were not verified")
        def input_loop():
            try:
                while True:
                    data = sys.stdin.buffer.read1(65536)
                    if not data:
                        break
                    process.stdin.write(data)
                    process.stdin.flush()
            except (OSError, BrokenPipeError):
                pass
            finally:
                stop()
        if not diagnostic:
            threading.Thread(target=input_loop, daemon=True).start()
        deadline = time.monotonic() + min(int(config.get("timeoutMs", 1800000)), 7200000) / 1000
        def watchdog():
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    stop()
                    return
                # Soft aggregate disk stop, in addition to per-file RLIMIT_FSIZE.
                try:
                    size = sum(p.stat().st_size for p in root.rglob("*") if not p.is_symlink() and p.is_file())
                    if size > 1024**3:
                        stop()
                        return
                except OSError:
                    pass
                time.sleep(1)
        threading.Thread(target=watchdog, daemon=True).start()
        while True:
            data = os.read(process.stdout.fileno(), 65536)
            if not data:
                break
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        code = process.wait()
        if code != 0:
            raise RuntimeError("isolated process failed (exit " + str(code) + ")")
    finally:
        stop()
        proxy.shutdown()
        proxy.server_close()
        # Only transient, trusted control files are removed. Workspaces persist.
        if control.parent == BASE / "runs" and control.name == run_id:
            shutil.rmtree(control)
        lock.close()
        if probe_created:
            shutil.rmtree(root)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--inside", action="store_true")
    parser.add_argument("--mode", choices=["run", "probe", "browser-probe", "list", "read", "cleanup", "purge"], default="run")
    args = parser.parse_args()
    if args.inside:
        inside()
        return
    raw = sys.stdin.buffer.readline(2 * 1024 * 1024)
    config = json.loads(raw)
    if args.mode == "probe":
        launch(config, True)
    elif args.mode == "browser-probe":
        launch(config, browser_probe=True)
    elif args.mode == "run":
        launch(config)
    elif args.mode in ["cleanup", "purge"]:
        run_id = valid_id(config["runId"])
        subprocess.run(["/usr/bin/systemctl", "--user", "stop", "coc-agent-" + run_id + ".scope"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        if args.mode == "purge":
            root, _, _ = paths(config)
            with open(root / "runner.lock", "w") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                expected = BASE / "tasks" / str(int(config["groupId"])) / valid_id(config["taskId"])
                if root != expected or root.resolve() != expected:
                    raise ValueError("unsafe purge target")
                shutil.rmtree(root)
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
        print("sandbox: " + str(error), file=sys.stderr)
        sys.exit(1)
