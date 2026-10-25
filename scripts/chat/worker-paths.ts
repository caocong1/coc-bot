/** Paths only, for PowerShell 5 launchers; never serialize model credentials. */
import { loadChatConfig } from '../../src/chat/ChatConfig';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
const config = loadChatConfig(1);
console.log(JSON.stringify({ data: config.dataDir, token: loadHarnessConfig(config.dataDir).tokenFile }));
