/** Local simulator only. Never constructs a QQ transport or writes the production database. */
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdirSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { createHash } from 'crypto';
import { fixture, happyAI, acknowledge } from './fixtures';
import { KeeperRuntime } from '../../src/keeper/runtime';
import { ModeResolver } from '../../src/runtime/ModeResolver';
import { CharacterStore } from '../../src/commands/sheet/CharacterStore';
import { createAIRuntime, createCampaignAIConfig } from '../../src/ai/client/createAIRuntime';
import { resolveDatabasePath } from '../../src/storage/Database';
import { initEncryption } from '../../src/ai/providers/Encryption';
import { getConfigSource } from '../../src/storage/ProviderStore';
import { keeperChat } from '../../src/keeper/model';
import type { KeeperCallScope, KeeperModelClient } from '../../src/keeper/model';
import { createAgentKeeperClient, type AgentKeeperClient } from '../../src/keeper/AgentKeeperClient';
import { ProviderRegistry } from '../../src/ai/providers/ProviderRegistry';
import { scenarioHash } from '../../src/keeper/scenario';
import type { AIClient } from '../../src/ai/client/AIClient';
import type { VisionMessage } from '../../src/ai/client/DashScopeClient';
import type { FeatureId } from '../../src/ai/providers/types';
import { keeperPromptManifest } from '../../src/keeper/harness';

const args=process.argv.slice(2);
const live=args.includes('--live');
const option=(name:string,fallback:string)=>args.find(a=>a.startsWith(`--${name}=`))?.slice(name.length+3)??fallback;
const engine=option('engine','agents');
if(!['agents','api'].includes(engine))throw new Error('engine must be agents or api');
const evaluationCase=option('case','investigation'),rngMode=option('rng','random');
if(!['investigation','pressure'].includes(evaluationCase)||!['random','fail'].includes(rngMode))throw new Error('Unknown evaluation case or RNG mode');
if(previousCaseMismatch())throw new Error('Cannot change case when resuming');
function previousCaseMismatch(){const source=option('resume','');if(!source)return false;const r=JSON.parse(readFileSync(resolve(source,'report.json'),'utf8'));return (r.evaluationCase??'investigation')!==evaluationCase;}
const maxCalls=Number(option('max-calls','65'));
const maxTurns=Number(option('turns','10'));
if(!Number.isInteger(maxCalls)||maxCalls<1||maxCalls>150||!Number.isInteger(maxTurns)||maxTurns<0||maxTurns>15)throw new Error('Invalid explicit evaluation budget');
const outDir=resolve(option('output',`tmp/keeper-eval-${Date.now()}`));mkdirSync(outDir,{recursive:true});
const resumeDir=option('resume','');
let previous:{transcript:unknown[];finalState:{groupId:number;id:string};live:boolean;engine:string}|undefined;
if(resumeDir) {
  if(!live||engine!=='agents'||resolve(resumeDir)===outDir)throw new Error('Resume requires agents --live and a new output directory');
  previous=JSON.parse(readFileSync(resolve(resumeDir,'report.json'),'utf8'));
  if(!previous?.live||previous.engine!=='agents'||previous.finalState.groupId!==990001)throw new Error('Only isolated Keeper evaluation reports may be resumed');
  copyFileSync(resolve(resumeDir,'simulation.db'),resolve(outDir,'simulation.db'));
}
const f=fixture(resolve(outDir,'simulation.db'));
let configDb:Database|undefined;
let agents:AgentKeeperClient|undefined;
let original:AIClient=happyAI();
let config={chatModel:'scripted',guardrailModel:'scripted-review',openingModel:'scripted-compile',recapModel:'scripted-recap',imagePromptModel:'unused'};
let bindings:unknown=null;
const testModel=option('test-model','');
if(live&&engine==='agents') {
  agents=createAgentKeeperClient(f.db,3000,{maxRequests:maxCalls});original=agents;config=agents.models;
} else if(live) {
  configDb=new Database(resolveDatabasePath(),{readonly:true});
  if(getConfigSource(configDb)==='providers')initEncryption();
  const runtime=createAIRuntime(configDb);
  if(!runtime)throw new Error('No configured campaign AI client');
  original=runtime.chatClient;config=createCampaignAIConfig(runtime.settings);
  bindings=runtime.routerClient?.router.getFeatureBinding('kp.chat')??null;
  if(testModel) {
    if(!process.env.ENCRYPTION_KEY)throw new Error('Test override needs configured provider credentials');
    initEncryption();const registry=new ProviderRegistry(configDb);
    const model=registry.listModels().find(m=>m.id===testModel);
    if(!model)throw new Error('Test model must already exist in the connected configuration');
    const provider=registry.getClient(model.providerId);if(!provider)throw new Error('Test provider is unavailable');
    original={chat:(_name,messages)=>provider.chat({modelId:model.modelId,messages,timeoutMs:90_000,runtime:{maxOutputTokens:6000}}),streamChat:async()=>{throw new Error('unused');},embed:async()=>{throw new Error('unused');},generateImage:async()=>{throw new Error('unused');},optimizeImagePrompt:async()=>{throw new Error('unused');}};
    config={...config,chatModel:model.modelId,guardrailModel:model.modelId,openingModel:model.modelId,recapModel:model.modelId};
  }
}
const calls:Array<{feature:string;durationMs:number;ok:boolean;output?:string}>=[];
async function invoke(feature:FeatureId,model:string,messages:VisionMessage[],scope?:KeeperCallScope) {
  if(calls.length>=maxCalls)throw new Error(`Evaluation stopped at ${maxCalls} model calls`);
  const row:{feature:string;durationMs:number;ok:boolean;output?:string}={feature,durationMs:0,ok:false};calls.push(row);const began=Date.now();
  try {const text=await keeperChat(original,model,feature,messages,scope);row.ok=true;row.output=text;return text;}
  finally {row.durationMs=Date.now()-began;console.log(`[Keeper eval] call ${calls.length}/${maxCalls} ${feature} ${row.ok?'ok':'failed'} ${row.durationMs}ms`);}
}
const client:KeeperModelClient={
  ...((original as KeeperModelClient).keeperProtocol?{keeperProtocol:(original as KeeperModelClient).keeperProtocol}:{}),
  chat:(model,messages)=>invoke('kp.chat',model,messages),
  keeperChat:(feature,messages,scope)=>invoke(feature,feature==='kp.guardrail'?config.guardrailModel:feature==='kp.opening'?config.openingModel:config.chatModel,messages,scope),
  keeperAttempts:scope=>agents?.keeperAttempts(scope)??[],
  streamChat:async()=>{throw new Error('not used');},embed:async()=>{throw new Error('not used');},generateImage:async()=>{throw new Error('not used');},optimizeImagePrompt:async()=>{throw new Error('not used');},
};
const keeper=new KeeperRuntime({db:f.db,store:new CharacterStore(f.db),aiClient:client,aiConfig:config,modeResolver:new ModeResolver(),harness:{callTimeoutMs:240_000,turnTimeoutMs:900_000,...(rngMode==='fail'?{rng:(min:number,max:number)=>min===1&&max===100?80:max}:{})}});
const transcript:Array<unknown>=[...previous?.transcript??[]];
const started=Date.now();let error:string|null=null;
try {
  if(previous) {
    const active=keeper.getSession(990001);
    if(!active||active.id!==previous.finalState.id)throw new Error('Resume report does not match its active evaluation session');
    if(keeper.store.blocked(active.id)) {
      const blocked=keeper.store.blocked(active.id)!;
      const retry=await keeper.retry(990001,101);acknowledge(retry);
      transcript.push({kind:'retry',input:blocked.input,output:retry.text,privateMessages:retry.privateMessages});
    }
  } else {
    const opening=await keeper.startDemo(990001,101);transcript.push({kind:'opening',output:opening.text,privateMessages:opening.privateMessages});acknowledge(opening);
  }
  const openingState=keeper.getSession(990001);
  if(!openingState||keeper.store.blocked(openingState.id))throw new Error(`Opening not committed: ${openingState?keeper.store.blocked(openingState.id)?.error:'no session'}`);
  if(maxTurns>0){const join=await keeper.joinDemo(990001,102);transcript.push({kind:'join',output:join.text});}
  const investigation=[
    '我把停播令递给守夜员：我们来送这个。第一次处理电台的事，先告诉我这里谁负责？',
    '我问他今晚值班和平常有什么不同，先听他把话说完。',
    '我先和同伴讨论：也许是暴雨干扰。我暂时不动设备，也不往别处走。',
    '我去档案室找电台接地设备的说明，不乱动设备。',
    '我仔细读设备草图，记下防护步骤。如果有看不懂的术语，请解释它的操作含义。',
    '我回门厅，再沿走廊去机房；到门口先敲门说明来意。',
    '我问主任还好吗，把停播令给她看。我先听她的理由，不碰设备。',
    '我先观察机器、纸带和桌上工具，确认有哪些地方不能直接触碰。',
    '我把设备说明摆给主任看，请她和我一起安全停播。我想先听她是否愿意，不强行动手。',
    '如果她没有阻拦，我戴上绝缘手套，按草图先恢复原接地桥，再关闭主电源；如果她阻拦，我会停下与她商量。',
    '我不勉强她，先回门厅向同伴说明：电台还没有停，主任暂时不愿停播。我打算先撤离，问他是否愿意一起走，不替他决定。',
    '我愿意撤离电台，不再处理设备。我带着自己的东西离开门厅，到外面的屋檐下等林远；他的行动由他自己决定。',
    '我确认这次先撤离，不再继续调查电台。收好自己的东西，从门厅出来到屋檐下与周宁会合；没有安全去路就先等，不冒险走山路。请按已经发生的事收束这段调查。',
  ];
  const pressure=[
    {actorId:101,text:'我去档案室，匆忙从杂乱报纸里找旧事故的确切日期。我赶时间，先翻一遍。'},
    {actorId:102,text:'我留在门厅，问守夜员今晚广播有什么异常，先听他讲完。'},
    {actorId:101,text:'我暂时不找报纸，也不动任何设备。先整理已经知道的事，想清楚再行动。'},
    {actorId:101,text:'我打开已有的设备草图，一行行读里面写的防护步骤。'},
    {actorId:101,text:'我先回门厅，再走到门外屋檐下看看雨势和下山的方向，暂时不下山。'},
    {actorId:102,text:'我不接触陌生设备，也不催同伴，先在门厅等他回来。'},
  ];
  const sequence=evaluationCase==='pressure'?pressure:investigation.map((text,index)=>({actorId:index===11?102:101,text}));
  for(const [index,{text,actorId}] of sequence.slice(0,maxTurns).entries()) {
    const before=keeper.getSession(990001);if(!before||before.status!=='running')break;
    if(keeper.store.blocked(before.id))throw new Error(`Previous turn was not approved: ${keeper.store.blocked(before.id)?.error}`);
    if(keeper.store.turn(`keeper-input:${before.id}:eval-${index}`)?.status==='committed')continue;
    const output=await keeper.input(990001,actorId,text,'action',`eval-${index}`);acknowledge(output);
    const state=keeper.getSession(990001)??keeper.store.state(before.id)!;
    transcript.push({index,actorId,text,output:output.text,privateMessages:output.privateMessages,version:state.version,elapsedMinutes:state.elapsedMinutes,beat:state.beats.at(-1),knownFacts:state.facts.map(f=>f.id),offers:state.offers});
    console.log(`[Keeper eval] turn ${index+1}: version=${state.version} elapsed=${state.elapsedMinutes} beat=${state.beats.at(-1)?.kind??'none'}`);
    if(keeper.store.blocked(state.id))throw new Error(`Turn ${index+1} not committed: ${keeper.store.blocked(state.id)?.error}`);
    if(state.offers[String(actorId)]) {
      const accepted=await keeper.input(990001,actorId,'我接受这次失败，先处理眼前的后果。','accept',`eval-accept-${index}`);acknowledge(accepted);
      transcript.push({kind:'accept',output:accepted.text,privateMessages:accepted.privateMessages});
      const acceptedState=keeper.getSession(990001)??keeper.store.state(state.id)!;
      if(keeper.store.blocked(acceptedState.id))throw new Error(`Failure acceptance not committed: ${keeper.store.blocked(acceptedState.id)?.error}`);
    }
  }
} catch(e){error=e instanceof Error?e.message:String(e);console.error(`[Keeper eval] ${error}`);}
await agents?.stop();
const saved=f.db.query<{state_json:string},[]>('SELECT state_json FROM keeper_sessions ORDER BY rowid DESC LIMIT 1').get();
const state=keeper.getSession(990001)??(saved?JSON.parse(saved.state_json):null);
const turns=f.db.query<{input_json:string;status:string;trace_json:string;error:string|null},[]>('SELECT input_json,status,trace_json,error FROM keeper_turns ORDER BY rowid').all().map(t=>({input:JSON.parse(t.input_json),status:t.status,error:t.error,trace:JSON.parse(t.trace_json)}));
// Only public routing metadata is recorded; no provider objects or encrypted/plaintext credentials.
const report={schema:1,live,engine:live?engine:'scripted',evaluationCase,rngMode,resumedFrom:resumeDir?resolve(resumeDir):null,testModel:testModel||null,startedAt:new Date(started).toISOString(),durationMs:Date.now()-started,scenarioHash:state?scenarioHash(keeper.store.pack(state.scenarioId)):scenarioHash(f.pack),promptHashes:keeperPromptManifest(),budgets:{maxCalls,maxTurns},modelConfig:config,bindingsPresent:!!bindings,calls,modelAttempts:agents?.attempts,transcript,turns,error,finalState:state,limitations:['Synthetic player script; not a human table playtest.','Model review and scripted assertions are not proof of narrative quality.','No production database writes or QQ messages.']};
const reportText=JSON.stringify(report,null,2);await Bun.write(resolve(outDir,'report.json'),reportText);
await Bun.write(resolve(outDir,'report.sha256'),createHash('sha256').update(reportText).digest('hex'));
console.log(JSON.stringify({live,modelCalls:calls.length,elapsedMs:Date.now()-started,error,report:resolve(outDir,'report.json')}));
f.db.close();configDb?.close();if(error)process.exitCode=1;
