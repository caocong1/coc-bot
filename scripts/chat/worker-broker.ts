import { resolve } from 'path';
import { loadBrokerConfig, startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';

const config = loadBrokerConfig(resolve(process.env.CHAT_DATA_DIR || './data/chat'));
const broker = startLocalWorkerBroker(config);
console.log(`[Worker] 本地 Broker 已启动：127.0.0.1:${broker.server.port}，WSL=${config.distro}；只接受 token 鉴权，不提供宿主 shell`);
process.on('SIGINT', () => { broker.stop(); process.exit(0); });
process.on('SIGTERM', () => { broker.stop(); process.exit(0); });
