import {resolve} from 'path';
import type {Database} from 'bun:sqlite';
import {AgentKeeperClient,keeperWorkerProvider} from './AgentKeeperClient';
import {KeeperCodexBridge} from './CodexReviewBridge';
import {KEEPER_QUALITY} from './policy';
import {CodexClient,loadCodexConfig} from '../chat/CodexClient';
import {loadChatConfig} from '../chat/ChatConfig';
import {loadHarnessConfig} from '../chat/harness/HarnessConfig';
import {LocalWorkerClient,type TaskWorkerProvider} from '../chat/harness/LocalWorkerClient';

export interface WaitingModelOptions {model?:string;engine?:'swe'|'codex';maxRequests?:number;provider?:TaskWorkerProvider}
/** Separate queues, model, processes and conversations. Only authenticated transport may be shared. */
export function createKeeperWaitingClient(db:Database,serverPort=3000,options:WaitingModelOptions={}):AgentKeeperClient {
  const chat=loadChatConfig(serverPort),model=options.model??(process.env.KEEPER_WAIT_MODEL?.trim()||KEEPER_QUALITY.waitingModel);
  const engine=options.engine??(process.env.KEEPER_WAIT_ENGINE?.trim()||'swe');
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,119}$/.test(model)||!['swe','codex'].includes(engine))throw Error('等待旁白模型配置无效');
  const provider=keeperWorkerProvider(options.provider??new LocalWorkerClient(loadHarnessConfig(chat.dataDir)));
  const config=loadCodexConfig(resolve(chat.dataDir,'keeper-waiting')),reviewModel=engine==='codex'?model:config.model;
  // This bridge, queue and processes belong only to optional presentation, never to the main Keeper.
  const bridge=new KeeperCodexBridge(provider,reviewModel),reviewer=new CodexClient(db,{...config,model:reviewModel},bridge);
  return new AgentKeeperClient({provider,reviewer,model,reviewModel,primaryEngine:engine as 'swe'|'codex',fallbackEnabled:true,reuseProcess:true,maxRequests:options.maxRequests,timeoutMs:KEEPER_QUALITY.waitingCallMs,primaryTimeoutMs:KEEPER_QUALITY.waitingPrimaryMs,codexTimings:()=>bridge.timings,stopReviewer:()=>bridge.stop()});
}
