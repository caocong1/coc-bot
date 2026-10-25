"""Install an exact Playwright driver in the bot runtime; reuse system Chrome."""
import argparse
import hashlib
import json
import pathlib
import re
import subprocess

parser = argparse.ArgumentParser()
parser.add_argument("--version", default="1.64.1")
args = parser.parse_args()
if not re.fullmatch(r"\d+\.\d+\.\d+", args.version):
    raise SystemExit("an exact Playwright version is required")
root = pathlib.Path.home() / ".local/share/coc-bot-sandbox/runtime"
bun = root / "bun"
chrome = pathlib.Path("/opt/google/chrome/chrome")
browser = root / "browser"
if root.resolve() != root or browser.is_symlink() or not bun.is_file() or not chrome.is_file():
    raise SystemExit("prepare Bun and install official Google Chrome first")
browser.mkdir(mode=0o700, exist_ok=True)
(browser / "package.json").write_text(json.dumps({"private": True, "dependencies": {"playwright-core": args.version}}))
subprocess.run([str(bun), "install", "--ignore-scripts", "--cwd", str(browser)], check=True)
package = browser / "node_modules/playwright-core/package.json"
if json.loads(package.read_text())["version"] != args.version:
    raise SystemExit("Playwright version mismatch")
(browser / "manifest.json").write_text(json.dumps({
    "playwright": args.version, "source": "https://registry.npmjs.org/playwright-core/" + args.version,
    "lockSha256": hashlib.sha256((browser / "bun.lock").read_bytes()).hexdigest(),
    "chrome": subprocess.check_output([str(chrome), "--version"], text=True).strip(),
}, indent=2))
print("Pinned browser runtime ready; no personal browser profile is imported")
