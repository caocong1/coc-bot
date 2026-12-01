/** Offline research launcher; collection uses public pinned sources, never sends QQ messages. */
import { existsSync, mkdirSync } from 'fs';
import { join, resolve } from 'path';
import { imageAuthenticityPaths } from '../../src/chat/ImageAuthenticityModel';

const dataDir = resolve(process.env.CHAT_DATA_DIR || 'data/chat');
const runtime = imageAuthenticityPaths(dataDir);
const root = resolve(process.argv.find(x => x.startsWith('--root='))?.slice(7)
  || join(runtime.root, 'benchmarks', 'anime-compression-20261106'));
const python = join(runtime.root, 'benchmarks', 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const command = process.argv[2];
if (!['collect', 'collect-audit', 'score', 'select', 'report'].includes(command)) throw new Error('Use collect / collect-audit / score / select / report');
if (!existsSync(python)) throw new Error('Install the dedicated benchmark interpreter; see benchmark.py header. Production venv is not changed.');
mkdirSync(root, { recursive: true });
const proc = Bun.spawn([python, '-I', '-X', 'utf8', '-u', resolve(import.meta.dir, 'image-authenticity/benchmark.py'),
  command, '--root', root, '--runtime', runtime.root, ...process.argv.slice(3).filter(x => !x.startsWith('--root='))],
{ stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', windowsHide: true });
process.exitCode = await proc.exited;
