/** Real model, operator-imported module, isolated persistent DB, zero QQ transport. */
import { Database } from 'bun:sqlite';
import { readFileSync, mkdirSync, copyFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { createHash } from 'crypto';
import { fixture, acknowledge } from './fixtures';
import { LONG_SCENARIOS } from './long-scenarios';
import { createAgentKeeperClient } from '../../src/keeper/AgentKeeperClient';
import { KeeperRuntime } from '../../src/keeper/runtime';
import { validateScenario, scenarioHash } from '../../src/keeper/scenario';
import { KeeperStore } from '../../src/keeper/store';
import { CharacterStore } from '../../src/commands/sheet/CharacterStore';
import { ModeResolver } from '../../src/runtime/ModeResolver';
import { demoCharacter } from '../../src/keeper/demo';
import { snapshotPC } from '../../src/keeper/rules';
import type { KeeperModelClient, KeeperCallScope } from '../../src/keeper/model';
import type { KeeperState } from '../../src/keeper/types';
import { keeperPromptManifest } from '../../src/keeper/harness';
import { visibleView } from '../../src/keeper/reducer';
import { exact, json, oneOf, str } from '../../src/keeper/validation';
import { stageChapter } from './chapters';
import { loadBrokerConfig,startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { keeperLatencyValues,keeperReachedTurnIds } from './evaluation-metrics';
import {needsWorldTurn,worldInput,physicallyIncapacitated} from '../../src/keeper/aftermath';

const args=process.argv.slice(2),option=(key:string,fallback='')=>args.find(a=>a.startsWith(`--${key}=`))?.slice(key.length+3)??fallback;
if(!args.includes('--live'))throw Error('Explicit --live required');
const profile=option('profile'),sequence=LONG_SCENARIOS[profile];if(!sequence)throw Error('Unknown scenario profile');
const adaptive=args.includes('--adaptive'),playerStyle=option('player-style','mixed');if(!['mixed','reckless','cautious'].includes(playerStyle))throw Error('Unknown player style');
const maxCalls=Number(option('max-calls','110')),maxTurns=Number(option('turns','32'));
if(!Number.isInteger(maxCalls)||maxCalls<2||maxCalls>200||!Number.isInteger(maxTurns)||maxTurns<1||maxTurns>120)throw Error('Explicit evaluation budget invalid');
const out=resolve(option('output',`tmp/keeper-long-${profile}-${Date.now()}`));mkdirSync(out,{recursive:true});
const resumed=option('resume');let previous:any;
if(resumed){previous=JSON.parse(readFileSync(resolve(resumed,'report.json'),'utf8'));if(previous.profile!==profile||!!previous.adaptive!==adaptive||resolve(resumed)===out||!previous.live)throw Error('Resume must retain case and use a new output path');copyFileSync(resolve(resumed,'simulation.db'),resolve(out,'simulation.db'));}
const f=fixture(resolve(out,'simulation.db'));
let state:KeeperState,chapterSetup:unknown=previous?.chapterSetup??null;
if(resumed){state=f.store.state(previous.finalState.id)!;if(!state)throw Error('Missing resumed session');}
else {
  const prepared=JSON.parse(readFileSync(resolve(option('pack-report')),'utf8'));if(prepared.error||!prepared.result?.pack)throw Error('Scenario preparation must have passed source review');
  let pack=validateScenario(prepared.result.pack).pack;if(args.includes('--with-world'))pack=validateScenario({...pack,world:pack.world??{entities:[],links:[],rules:[],tasks:[]}}).pack;let hash=f.store.putPack(pack);
  state={...f.state,id:`long-${profile}-${Date.now()}`,groupId:990020+Object.keys(LONG_SCENARIOS).indexOf(profile),scenarioId:hash,players:[101,102,103].map((id,index)=>{const c=demoCharacter(id,index%2);c.name=['林远','周宁','陈墨'][index];c.inventory=(c.inventory??[]).filter(i=>i.name!=='停播令');c.skills={...c.skills,医学:40,急救:50,攀爬:40,游泳:40,潜行:40,'计算机使用':40};return snapshotPC(c,pack.entrySceneId);}),clocks:Object.fromEntries(pack.clocks.map(c=>[c.id,0]))};
  if(option('chapter')){const staged=stageChapter(option('chapter'),pack,state);pack=validateScenario(staged.pack).pack;state=staged.state;state.scenarioId=f.store.putPack(pack);chapterSetup=staged.setup;}
  f.store.create(state);
  if(needsWorldTurn(state))f.store.newTurn(state,worldInput(state),true);
}
const brokerPort=Number(option('broker-port','18281'));if(!Number.isInteger(brokerPort)||brokerPort<1024||brokerPort>65535)throw Error('Invalid temporary broker port');
const brokerConfig=args.includes('--local-broker')?{...loadBrokerConfig(resolve(out,'broker')),port:brokerPort}:null;
const broker=brokerConfig?startLocalWorkerBroker(brokerConfig):null;
const provider=brokerConfig?new LocalWorkerClient({...loadHarnessConfig(out),brokerUrl:`http://127.0.0.1:${brokerPort}`,tokenFile:brokerConfig.tokenFile}):undefined;
const ai=createAgentKeeperClient(f.db,3000,{maxRequests:maxCalls,provider});
const calls:Array<{feature:string;phase?:string;turnId?:string;durationMs:number;ok:boolean;output?:string}>=[];
const client:KeeperModelClient={keeperProtocol:'transaction',chat:ai.chat.bind(ai),embed:ai.embed.bind(ai),streamChat:ai.streamChat.bind(ai),generateImage:ai.generateImage.bind(ai),optimizeImagePrompt:ai.optimizeImagePrompt.bind(ai),keeperAttempts:ai.keeperAttempts.bind(ai),keeperChat:async(feature,messages,scope)=>{
  const row={feature,phase:scope?.phase,turnId:scope?.turnId,durationMs:0,ok:false,output:undefined as string|undefined};calls.push(row);const start=Date.now();
  try{const result=await ai.keeperChat(feature,messages,scope);row.ok=true;row.output=result;return result;}finally{row.durationMs=Date.now()-start;console.log(JSON.stringify({call:calls.length,phase:row.phase,ok:row.ok,ms:row.durationMs}));}
}};
const runtime=new KeeperRuntime({db:f.db,aiClient:client,aiConfig:ai.models,store:new CharacterStore(f.db),modeResolver:new ModeResolver()});
const playerPrompt='你是正在玩CoC的一名调查员，不是主持、评审或测试工程师。你不知道剧本和幕后，只能依据本次给你的角色视图、自己的过去和实际听到的公开话语。队友的群聊行动声明不等于你的角色已经亲眼知道私线结果，需要对话、会合或转述。只输出JSON {"kind":"action|accept|push|luck","text":"给主持的自然语言行动或台词","reason":"简短的玩家思路，供演练记录"}。每次一件具体、可执行的当前动作，可与NPC或同伴RP，不强迫结果，不知道不存在于视图的场景、道具、答案和技能数值。你不熟悉bot命令，用自然语言描述做法，不命令掷固定骰。接受失败、提出孤注新方法或消耗幸运必须由你自己明确选；luck的text只填所花整数，push填新的做法；有待定失败先处理，不重复普通检定。依当前回应调整，不机械照计划在门外声称已走到远处。不会为了完成模组自杀，也不以必须活着或必须大团圆改规则。角色的目标是关心眼前的人与自己、做出选择，容许恐惧、悲伤、失败、误判、撤退和留下疑问。不要要求主持提示下一步，不索取剧透；可以询问你真实不明白的处境或机制，不用内部ID。';
const playerSystemSuffix=" 只有offer非null才可选accept/push/luck；战斗或挣脱失败已经当场结算，不因说“接受失败”而产生待定选项。没有offer时用action表达停止尝试、等待、RP或新行动。feedback是你实际收到的系统答复，被拒绝的输入没有发生，请据此调整。";
async function choose(current:KeeperState,actorId:number,index:number,feedback:unknown[]) {
  const pack=f.store.pack(current.scenarioId),view=visibleView(current,pack,actorId),pc=current.players.find(p=>p.userId===actorId)!;
  const offer=current.offers[String(actorId)];
  // QQ table declarations are public; the store still filters GM private replies
  // to this recipient. Hearing a declaration never grants its unseen results.
  const history=f.store.history(state.id,actorId,8);
  const style=(playerStyle==='mixed'?(actorId===101?'你重视朋友且敢冒险，愿意主动接近和质问可疑人物，也会在真正受挫后改变做法。':actorId===102?'你比较谨慎，愿意观察、照应同伴和筹划，但不是永远拒绝一切风险。':'你有怀疑精神，喜欢检验说法和寻找不同办法，不预先知道真相。'):playerStyle==='reckless'?'你胆大而冲动，倾向尽快接近、质问或探索危险，但不故意自杀，也不凭空知道秘密。':'你比较谨慎，乐于观察和协作，也愿意为关心的人冒有意义的风险。')+'你已接受开场的调查动机，愿意亲自参与眼前的问题；在已有信息允许时落实具体行动，不把整件事交给警察/医生等NPC后永远等候。需要计划可以讨论，但不要同一个计划反复说却不实行。可以失败、撤退、求助或终止调查，这些选择应回应真实风险，而不是为了回避参与游戏。';
  const raw=await client.keeperChat!('kp.guardrail',[{role:'system',content:playerPrompt+playerSystemSuffix},{role:'user',content:JSON.stringify({role:pc.name,style,allowedInputKinds:offer?['action','accept','push','luck']:['action'],feedback,view:{...view,scenes:view.scenes.map(({name,description})=>({name,description})),facts:view.facts.map(f=>f.text)},ownCard:{attributes:pc.attributes,skills:pc.skills,hp:pc.hp,hpMax:pc.hpMax,san:pc.san,luck:pc.luck,inventory:pc.inventory,conditions:pc.conditions},offer:offer?{skill:offer.skill,target:offer.target,difficulty:offer.difficulty,roll:offer.roll,failure:offer.failure,pushFailure:offer.pushFailure}:null,history})}],{groupId:state.groupId,sessionId:state.id,turnId:`simulation-player-${index}-${actorId}`,phase:'evaluation-player'});
  const reply=exact(json(raw),['kind','text','reason']);return {kind:oneOf(reply.kind,['action','accept','push','luck']),text:str(reply.text,'player action',1500),reason:reply.reason===undefined?'':str(reply.reason,'player reason',1000)};
}
const transcript:any[]=[...previous?.transcript??[]];const started=Date.now();let error:string|null=null;
let stopReason=adaptive?'input-budget':'sequence-complete';
const checkpointRequested=()=>existsSync(resolve(out,'checkpoint.request'));
const committedActionCount=()=>f.db.query<{input_json:string},[string]>("SELECT input_json FROM keeper_turns WHERE session_id=? AND status='committed'").all(state.id).filter(t=>JSON.parse(t.input_json).id.startsWith(`keeper-input:${state.id}:long-`)).length;
const implementationFiles=[...new Set([
  ...new Bun.Glob('src/keeper/**/*.ts').scanSync('.'),...new Bun.Glob('src/keeper/prompts/*.md').scanSync('.'),
  'scripts/keeper/long-evaluate.ts','scripts/keeper/evaluation-metrics.ts','scripts/keeper/chapters.ts','scripts/chat/sandbox/worker.py','scripts/chat/sandbox/transport.py','scripts/chat/sandbox/codex-acp.ts',
  'src/chat/harness/LocalWorkerBroker.ts','src/chat/harness/LocalWorkerClient.ts','src/chat/acp/AcpClient.ts','src/chat/CodexClient.ts',
])].sort();
const implementationManifest=()=>Object.fromEntries(implementationFiles.map(path=>[path,createHash('sha256').update(readFileSync(path)).digest('hex')]));
const implementationHashes=implementationManifest();
const changedImplementation=()=>{const current=implementationManifest();return implementationFiles.filter(path=>current[path]!==implementationHashes[path]);};
const assertImplementation=()=>{const changed=changedImplementation();if(changed.length)throw Error(`演练实现或提示词已变更，保存检查点后须用新进程继续：${changed.join(', ')}`);};
const resumeAfter=previous?Math.max(-1,...previous.transcript.map((t:any)=>t.index).filter((i:unknown)=>Number.isInteger(i))):-1;
try {
  const active=runtime.getSession(state.groupId);if(!active)throw Error('No active case');
  const blocked=f.store.blocked(state.id);if(blocked){const begin=Date.now();const reply=await runtime.retry(state.groupId,state.ownerId);acknowledge(reply);transcript.push({kind:'retry',input:blocked.input,durationMs:Date.now()-begin,output:reply.text,privateMessages:reply.privateMessages});if(f.store.blocked(state.id))throw Error(`Retry failed: ${f.store.blocked(state.id)?.error}`);}
  if(!f.store.turn(`keeper-input:${state.id}:opening`)&&!needsWorldTurn(f.store.state(state.id)!)&&f.store.state(state.id)!.players.some(p=>!physicallyIncapacitated(p))){const begin=Date.now();const reply=await runtime.input(state.groupId,101,chapterSetup?'开始本次章节当前现场，按已记录的处境，不跳过尚未发生的选择。':'开始调查，所有PC只已经在剧本入口。','opening','opening');acknowledge(reply);transcript.push({kind:'opening',durationMs:Date.now()-begin,output:reply.text,privateMessages:reply.privateMessages});if(f.store.blocked(state.id))throw Error(`Opening failed: ${f.store.blocked(state.id)?.error}`);}
  let committedActions=committedActionCount();
  const inputs=adaptive?Array.from({length:maxTurns+8},(_,i)=>[resumeAfter+1+i,''] as const):sequence.slice(0,maxTurns).map((text,index)=>[index,text] as const);
  for(const [index,scriptText] of inputs) {
    if(checkpointRequested()){stopReason='operator-checkpoint';break;}
    if(index<=resumeAfter)continue; // Do not fill old rejected/invalid input slots with newly invented later actions.
    assertImplementation();
    let current=f.store.state(state.id)!;if(current.status!=='running'){stopReason=current.status;break;}
    // Host-owned NPC aftermath needs no fabricated player action or perception.
    for(let worldSteps=0;worldSteps<8;worldSteps++){
      const queued=f.store.queued(state.id)[0];if(!queued||queued.input.kind!=='world')break;
      const begin=Date.now(),reply=await runtime.retry(state.groupId,state.ownerId);acknowledge(reply);
      transcript.push({kind:'world',turnId:queued.id,input:queued.input,committed:f.store.turn(queued.id)?.status==='committed',durationMs:Date.now()-begin,output:reply.text,privateMessages:reply.privateMessages});
      if(f.store.blocked(state.id))throw Error(`World aftermath failed: ${f.store.blocked(state.id)?.error}`);
      current=f.store.state(state.id)!;if(current.status!=='running')break;
    }
    if(current.status!=='running'){stopReason=current.status;break;}
    if(adaptive&&committedActions>=maxTurns){stopReason='target-committed-actions';break;}
    if(f.store.turn(`keeper-input:${state.id}:long-${index}`)?.status==='committed')continue;
    const living=current.players.filter(p=>p.hp>0&&!p.conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥','永久疯狂'].includes(c)));if(!living.length){stopReason='investigators-incapacitated';transcript.push({kind:'all-incapacitated',index,conditions:current.players.map(p=>({userId:p.userId,hp:p.hp,conditions:p.conditions}))});break;}
    const combatActor=current.combat?.pending?.targetUserId??(current.combat?.order[current.combat.index]?.startsWith('pc:')?Number(current.combat.order[current.combat.index].slice(3)):undefined);
    const chaseActor=current.chase?.pendingCombat?.pending?.targetUserId??(current.chase?.order[current.chase.index]?.startsWith('pc:')?Number(current.chase.order[current.chase.index].slice(3)):undefined);
    const actor=adaptive?living.find(p=>p.userId===(combatActor??chaseActor))??living.find(p=>current.offers[String(p.userId)])??living[index%living.length]:([2,13,17,24].includes(index)?living.find(p=>p.userId!==101):living.find(p=>p.userId===101))??living[0];
    const feedback=transcript.filter(t=>t.actorId===actor.userId&&t.committed===false).slice(-3).map(t=>({kind:t.inputKind,text:t.text,reply:t.output}));
    const chosen=adaptive?await choose(current,actor.userId,index,feedback):{kind:'action' as const,text:scriptText,reason:'fixed source-aware script'};
    if(checkpointRequested()){stopReason='operator-checkpoint';break;}
    assertImplementation();
    const {text,kind}=chosen;const begin=Date.now();const output=await runtime.input(state.groupId,actor.userId,text,kind,`long-${index}`);acknowledge(output);
    const next=f.store.state(state.id)!,turnId=`keeper-input:${state.id}:long-${index}`,committed=f.store.turn(turnId)?.status==='committed';if(committed)committedActions++;
    transcript.push({index,turnId,actorId:actor.userId,inputKind:kind,text,playerReason:chosen.reason,committed,durationMs:Date.now()-begin,output:output.text,privateMessages:output.privateMessages,before:{elapsed:current.elapsedMinutes,players:current.players.map(p=>({userId:p.userId,hp:p.hp,san:p.san,sceneId:p.sceneId,conditions:p.conditions}))},after:{elapsed:next.elapsedMinutes,clocks:next.clocks,players:next.players.map(p=>({userId:p.userId,hp:p.hp,san:p.san,sceneId:p.sceneId,conditions:p.conditions}))},beat:next.beats.at(-1),offers:next.offers});
    console.log(JSON.stringify({turn:index+1,actor:actor.userId,ms:Date.now()-begin,version:next.version,elapsed:next.elapsedMinutes,conditions:next.players.map(p=>p.conditions)}));
    if(f.store.blocked(state.id))throw Error(`Turn ${index+1} failed: ${f.store.blocked(state.id)?.error}`);
    if(!adaptive&&next.offers[String(actor.userId)]){const begin=Date.now();const output=await runtime.input(state.groupId,actor.userId,'我接受这次失败的实际后果。','accept',`accept-${index}`);acknowledge(output);transcript.push({kind:'accept',index,actorId:actor.userId,durationMs:Date.now()-begin,output:output.text,privateMessages:output.privateMessages});if(f.store.blocked(state.id))throw Error(`Accept ${index+1} failed: ${f.store.blocked(state.id)?.error}`);}
  }
}catch(e){stopReason='error';error=e instanceof Error?e.message:String(e);console.error(error);}
await ai.stop();broker?.stop();const finalState=f.store.state(state.id)!;
const reachedKeeper=keeperReachedTurnIds(f.db.query<{id:string;status:string;trace_json:string},[]>('SELECT id,status,trace_json FROM keeper_turns').all(),[...previous?.calls??[],...calls]);
const values=keeperLatencyValues(transcript,reachedKeeper,state.id);
const quantile=(p:number)=>values.length?values[Math.min(values.length-1,Math.ceil(values.length*p)-1)]:null;
const turns=f.db.query<{input_json:string;status:string;trace_json:string;error:string|null},[]>('SELECT input_json,status,trace_json,error FROM keeper_turns ORDER BY rowid').all().map(t=>({input:JSON.parse(t.input_json),status:t.status,error:t.error,trace:JSON.parse(t.trace_json)}));
const report={schema:1,live:true,profile,adaptive,playerStyle,resumedFrom:resumed?resolve(resumed):null,startedAt:new Date(started).toISOString(),durationMs:Date.now()-started,budgets:{maxCalls,maxTurns},scenarioHash:scenarioHash(f.store.pack(state.scenarioId)),promptHashes:keeperPromptManifest(),playerPromptHash:createHash('sha256').update(playerPrompt+playerSystemSuffix).digest('hex'),models:ai.models,calls,modelAttempts:ai.attempts,latency:{unit:'ms',includesRepairs:true,excludes:'opening, simulator setup and simulated-player generation; all raw calls also retained',count:values.length,p50:quantile(.5),p95:quantile(.95),max:values.at(-1)??null,under30s:values.filter(n=>n<=30000).length},transcript,turns,finalState,error,limitations:[adaptive?'Synthetic player model sees only its own view, no GM sources; still not a human table.':'Fixed source-aware player script; not blind and not a human table.','Requested actions are not proof they occurred; inspect committed flags and state.','Campaign quality requires reading transcript; completion/survival/discovery are not reward metrics.','Per-turn frozen prompt hashes are retained in the simulation database event audits.','No production state writes or QQ messages.']};
const invocationValues=keeperLatencyValues(transcript.slice(previous?.transcript?.length??0),reachedKeeper,state.id);
const invocationQuantile=(p:number)=>invocationValues.length?invocationValues[Math.min(invocationValues.length-1,Math.ceil(invocationValues.length*p)-1)]:null;
Object.assign(report,{implementationHashes,implementationChanged:changedImplementation(),chapterSetup,progress:{stopReason,targetCommittedActions:maxTurns,committedActions:committedActionCount(),rejectedInputs:transcript.filter(t=>t.kind!=='world'&&t.committed===false&&!reachedKeeper.has(t.turnId??`keeper-input:${state.id}:long-${t.index}`)).length,maxNewInputs:maxTurns+8},invocationLatency:{count:invocationValues.length,p50:invocationQuantile(.5),p95:invocationQuantile(.95),max:invocationValues.at(-1)??null,under30s:invocationValues.filter(n=>n<=30000).length,includesRepairsAndFailures:true,excludes:'inherited transcript, opening, simulator generation, preflight rejections'},previousError:previous?.error??null});
const serialized=JSON.stringify(report,null,2);await Bun.write(resolve(out,'report.json'),serialized);await Bun.write(resolve(out,'report.sha256'),createHash('sha256').update(serialized).digest('hex'));f.db.close();console.log(JSON.stringify({report:resolve(out,'report.json'),error,latency:report.latency}));if(error)process.exitCode=1;
