"""Install an exact official Codex runtime; never copies personal auth/config."""
import argparse
import hashlib
import json
import os
import pathlib
import re
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument('--version', default='0.172.0')
args = parser.parse_args()
if not re.fullmatch(r'\d+\.\d+\.\d+', args.version):
    raise SystemExit('an exact CLI version is required')
runtime = pathlib.Path.home() / '.local/share/coc-bot-sandbox/runtime'
directory = runtime / 'codex'
directory.mkdir(parents=True, exist_ok=True, mode=0o700)
if directory.is_symlink() or directory.resolve() != directory:
    raise SystemExit('unsafe runtime directory')
release = directory / 'versions' / args.version
release.mkdir(parents=True, exist_ok=True, mode=0o700)
if release.resolve() != release:
    raise SystemExit('unsafe runtime release directory')
package = release / 'package.json'
if not package.exists():
    package.write_text('{"private":true}\n', encoding='utf-8')
subprocess.run([str(runtime / 'bun'), 'add', '--ignore-scripts', '--exact', '@openai/codex@' + args.version], cwd=release, check=True)
binaries = list((release / 'node_modules/@openai').glob('codex-*/vendor/*/bin/codex'))
if len(binaries) != 1:
    raise SystemExit('native Codex binary was not installed')
binary = binaries[0]
version = subprocess.check_output([str(binary), '--version'], text=True).strip()
if version != 'codex-cli ' + args.version:
    raise SystemExit('Codex version mismatch')
with binary.open('rb') as stream:
    sha256 = hashlib.file_digest(stream, 'sha256').hexdigest()
manifest = {'version': args.version, 'binary': str(binary.relative_to(directory)), 'sha256': sha256}
# Publish only after verifying the new executable. Existing workers keep their
# bind-mounted executable, and earlier releases remain available for rollback.
descriptor, temporary = tempfile.mkstemp(prefix='.manifest-', dir=directory)
try:
    with os.fdopen(descriptor, 'w', encoding='utf-8') as stream:
        json.dump(manifest, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, directory / 'manifest.json')
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
print('Pinned Codex runtime ready: ' + version)
