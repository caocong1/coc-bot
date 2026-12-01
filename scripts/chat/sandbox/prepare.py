"""Explicit local setup; installs a pinned Bun only in this bot's runtime directory."""
import argparse
import hashlib
import io
import json
import os
import pathlib
import platform
import re
import shutil
import subprocess
import tempfile
import urllib.request
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument("--bun-version", default="1.3.10")
args = parser.parse_args()
if not re.fullmatch(r"\d+\.\d+\.\d+", args.bun_version):
    raise SystemExit("use a pinned Bun x.y.z version")
for name in ["bwrap", "systemd-run", "systemctl", "python3", "fuse2fs", "fusermount3", "mkfs.ext4"]:
    if not shutil.which(name):
        raise SystemExit("missing " + name + "; install the distribution package first")
if subprocess.run(["systemctl", "--user", "show-environment"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode != 0:
    raise SystemExit("systemd user manager unavailable; do not run without cgroups")
units = pathlib.Path.home() / '.config/systemd/user'
units.mkdir(parents=True, exist_ok=True)
for name, memory, cpu, pids in [('coc-agent', '8G', '400%', 4096), ('coc-storage', '1G', '100%', 1024)]:
    (units / (name + '.slice')).write_text('[Unit]\nDescription=CoC bot bounded ' + name + '\n[Slice]\nMemoryMax=' + memory
        + '\nMemorySwapMax=0\nCPUQuota=' + cpu + '\nTasksMax=' + str(pids) + '\n', encoding='utf-8')
subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
root = pathlib.Path.home() / ".local/share/coc-bot-sandbox"
runtime = root / "runtime"
runtime.mkdir(parents=True, exist_ok=True, mode=0o700)
if root.resolve() != root or runtime.is_symlink():
    raise SystemExit("unsafe runtime directory")
target = runtime / "bun"
existing = subprocess.run([str(target), "--version"], capture_output=True, text=True) if target.is_file() else None
if existing is None or existing.returncode != 0 or existing.stdout.strip() != args.bun_version:
    architecture = "aarch64" if platform.machine() in ["aarch64", "arm64"] else "x64-baseline"
    package = "bun-linux-" + architecture
    url = "https://github.com/oven-sh/bun/releases/download/bun-v" + args.bun_version + "/" + package + ".zip"
    print("Downloading pinned Bun " + args.bun_version + " from the official release", flush=True)
    with urllib.request.urlopen(url, timeout=60) as response:
        data = response.read(100 * 1024 * 1024 + 1)
    if len(data) > 100 * 1024 * 1024:
        raise SystemExit("unexpected release size")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        binary = archive.read(package + "/bun")
    descriptor, temporary = tempfile.mkstemp(prefix="bun-", dir=runtime)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(binary)
        os.chmod(temporary, 0o755)
        result = subprocess.run([temporary, "--version"], capture_output=True, text=True, check=True)
        if result.stdout.strip() != args.bun_version:
            raise SystemExit("release version mismatch")
        os.replace(temporary, target)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    (runtime / "manifest.json").write_text(json.dumps({"bun": args.bun_version, "source": url, "sha256": hashlib.sha256(binary).hexdigest()}, indent=2))
print("Bun " + subprocess.check_output([str(target), "--version"], text=True).strip() + " ready; no personal profile was changed")
