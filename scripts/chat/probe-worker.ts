import { resolve } from 'path';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';

const config = loadHarnessConfig(resolve(process.env.CHAT_DATA_DIR || './data/chat'));
const client = new LocalWorkerClient(config);
await client.probe();
console.log('本地 Worker 探测通过：宿主路径不可见、直连网络与私网代理被拒绝、规则和扩展只读、cgroup 配额已核对。');
console.log(JSON.stringify({ capabilities: client.capabilities }));
