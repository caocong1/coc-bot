/** Real optional narrator, isolated checkpoint and QQ substitute. Explicitly not a blind playtest. */
import {copyFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'fs';
import {resolve} from 'path';
import {createHash} from 'crypto';
import {fixture,acknowledge} from './fixtures';
import {createAgentKeeperClient} from '../../src/keeper/AgentKeeperClient';
import {createKeeperWaitingClient} from '../../src/keeper/WaitingModelClient';
import {KeeperWaitingNarrator,waitingContext} from '../../src/keeper/waiting';
import {KeeperRuntime} from '../../src/keeper/runtime';
import {CharacterStore} from '../../src/commands/sheet/CharacterStore';
import {ModeResolver} from '../../src/runtime/ModeResolver';
import {loadBrokerConfig,startLocalWorkerBroker} from '../../src/chat/harness/LocalWorkerBroker';
import {loadHarnessConfig} from '../../src/chat/harness/HarnessConfig';
import {LocalWorkerClient,type TaskWorkerProvider} from '../../src/chat/harness/LocalWorkerClient';
import type {KeeperModelClient,KeeperCallScope} from '../../src/keeper/model';
import {json,exact} from '../../src/keeper/validation';
import {KEEPER_QUALITY} from '../../src/keeper/policy';

const args=process.argv.slice(2),option=(key:string,fallback='')=>args.find(a=>a.startsWith(`--${key}=`))?.slice(key.length+3)??fallback;
if(!args.includes('--live'))throw Error('Explicit --live required');
const mode=option('mode','isolated'),maxMain=Number(option('max-main-calls')),maxWait=Number(option('max-wait-calls')),interval=Number(option('interval-ms','60000'));
const slots=Number(option('slots','1'));if(!Number.isSafeInteger(slots)||slots<1||slots>8||mode==='integrated'&&slots!==1)throw Error('Use 1..8 minute slots for the explicitly held isolated probe');
if(!['isolated','integrated'].includes(mode)||!option('max-main-calls')||!option('max-wait-calls')||!Number.isInteger(maxMain)||maxMain<0||maxMain>40||!Number.isInteger(maxWait)||maxWait<2||maxWait>30||!Number.isInteger(interval)||interval<1000||interval>60000||mode==='integrated'&&maxMain<2)throw Error('Explicit bounded call budgets and valid mode required');
const source=resolve(option('snapshot')),out=resolve(option('output')),port=Number(option('broker-port','18281'));
if(!option('snapshot')||!option('output')||source===out||existsSync(out)||!Number.isInteger(port)||port<1024||port>65535)throw Error('Use a successful live checkpoint and new output directory');
const old=JSON.parse(readFileSync(resolve(source,'report.json'),'utf8'));if(!old.live||old.error||old.finalState?.status!=='running')throw Error('Source must be a successful live invocation with a running campaign');
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex'),sourceDb=resolve(source,'simulation.db'),sourceDbHash=sha(readFileSync(sourceDb));
mkdirSync(out,{recursive:true});copyFileSync(sourceDb,resolve(out,'simulation.db'));const f=fixture(resolve(out,'simulation.db')),before=f.store.state(old.finalState.id)!;
const actorId=before.chase?.pendingCombat?.pending?.targetUserId??(before.chase?.order[before.chase.index]?.startsWith('pc:')?Number(before.chase.order[before.chase.index].slice(3)):before.players.find(p=>p.hp>0)?.userId);
if(!actorId)throw Error('No conscious investigator for a reader-scoped probe');
const files=[...new Bun.Glob('src/keeper/**/*.ts').scanSync('.'),...new Bun.Glob('src/keeper/prompts/*.md').scanSync('.'),'scripts/keeper/probe-waiting-live.ts','src/runtime/CampaignOutputDelivery.ts',
  'src/chat/harness/LocalWorkerBroker.ts','src/chat/harness/LocalWorkerClient.ts','src/chat/CodexClient.ts','src/chat/acp/AcpClient.ts',
  'scripts/chat/sandbox/worker.py','scripts/chat/sandbox/transport.py','scripts/chat/sandbox/app_transport.py','scripts/chat/sandbox/codex-acp.ts','scripts/chat/sandbox/codex-protocol.ts'];
const manifest=()=>Object.fromEntries(files.map(p=>[p,sha(readFileSync(p))])),implementation=manifest();
const config={...loadBrokerConfig(resolve(out,'broker')),port},broker=startLocalWorkerBroker(config),provider=new LocalWorkerClient({...loadHarnessConfig(out),brokerUrl:`http://127.0.0.1:${port}`,tokenFile:config.tokenFile});
const rawMain=mode==='integrated'?createAgentKeeperClient(f.db,3000,{maxRequests:maxMain,provider}):undefined;
const waitingBase=rawMain?.workerProvider??provider,faultPrimary=args.includes('--fault-primary'),requireNotice=args.includes('--require-notice');
const waitingProvider:TaskWorkerProvider=faultPrimary?{
  get capabilities(){return waitingBase.capabilities;},probe:()=>waitingBase.probe(),
  spawn:(spec,rules,control)=>{if(spec.engine!=='codex')return Promise.reject(Error('操作者注入的等待主通道初始化失败（非真实服务故障）'));return waitingBase.spawn(spec,rules,control);},
  list:spec=>waitingBase.list(spec),read:(...args)=>waitingBase.read(...args),cleanup:spec=>waitingBase.cleanup(spec),purge:spec=>waitingBase.purge(spec),
}:waitingBase;
const rawWait=createKeeperWaitingClient(f.db,3000,{maxRequests:maxWait,provider:waitingProvider,model:option('wait-model')||undefined});
const calls:Array<{lane:string;phase?:string;turnId?:string;ms:number;ok:boolean;output?:string}>=[];
function observe(ai:ReturnType<typeof createAgentKeeperClient>,lane:string):KeeperModelClient{return{keeperProtocol:'transaction',chat:ai.chat.bind(ai),embed:ai.embed.bind(ai),streamChat:ai.streamChat.bind(ai),generateImage:ai.generateImage.bind(ai),optimizeImagePrompt:ai.optimizeImagePrompt.bind(ai),keeperAttempts:ai.keeperAttempts.bind(ai),keeperChat:async(feature,messages,scope)=>{
  const c={lane,phase:scope?.phase,turnId:scope?.turnId,ms:0,ok:false,output:undefined as string|undefined};calls.push(c);const start=Date.now();try{c.output=await ai.keeperChat(feature,messages,scope);c.ok=true;return c.output;}finally{c.ms=Date.now()-start;console.log(JSON.stringify({lane,phase:c.phase,ms:c.ms,ok:c.ok}));}
}};}
const fast=observe(rawWait,'waiting'),started=Date.now(),transportEvents:Array<{kind:string;atMs:number;audience?:unknown;text?:string;id?:string}>=[];
const transport={send:async(notice:import('../../src/keeper/WaitingStore').WaitingNotice)=>{transportEvents.push({kind:'send',atMs:Date.now()-started,audience:notice.audience,text:notice.text,id:notice.id});return 1000+transportEvents.length;},retract:async(notice:import('../../src/keeper/WaitingStore').WaitingNotice)=>{transportEvents.push({kind:'retract',atMs:Date.now()-started,id:notice.id});}};
let error:string|null=null,formalOutput:unknown,challenge:unknown,narrator:KeeperWaitingNarrator|undefined,runtime:KeeperRuntime|undefined;
try{
  const text=option('text','陈墨，能听见我说话吗？我问他现在的情况。');
  if(mode==='integrated'){
    runtime=new KeeperRuntime({db:f.db,aiClient:observe(rawMain!,'main'),aiConfig:rawMain!.models,store:new CharacterStore(f.db),modeResolver:new ModeResolver()});runtime.setWaitingPresentation(fast,transport,{model:rawWait.models.chatModel,intervalMs:interval});
    const reply=await runtime.input(before.groupId,actorId,text,'action','quality-waiting-probe');acknowledge(reply);formalOutput={text:reply.text,privateMessages:reply.privateMessages};
    const turn=f.store.turn(`keeper-input:${before.id}:quality-waiting-probe`);if(turn?.status!=='committed')throw Error(turn?.error??'Formal turn did not commit');
  }else{
    const turn=f.store.newTurn(before,{id:`keeper-input:${before.id}:waiting-presentation-probe`,kind:'action',actorId,text,createdAt:new Date().toISOString()});
    narrator=new KeeperWaitingNarrator(f.store,fast,transport,{model:rawWait.models.chatModel,intervalMs:interval});const lease=narrator.start(before,f.store.pack(before.scenarioId),turn),deadline=Date.now()+slots*interval+2*KEEPER_QUALITY.waitingCallMs+15_000;
    try{let completed=false;while(Date.now()<deadline){const rows=f.db.query<{status:string},[string]>('SELECT status FROM keeper_wait_notices WHERE turn_id=?').all(turn.id);if(rows.filter(r=>!['generating','ready','sending'].includes(r.status)).length>=slots){completed=true;break;}await Bun.sleep(250);}if(!completed)throw Error('Waiting probe exceeded its explicit observation deadline');}
    finally{await lease.finish();}
    if(calls.some(c=>c.lane==='waiting'&&!c.ok))throw Error('Optional call failed without recovery; raw model attempts are retained');
    if(requireNotice&&!transportEvents.some(e=>e.kind==='send'))throw Error('No approved scene notice was delivered within the explicit probe slots');
    if(args.includes('--challenge')){
      const context=waitingContext(f.store,before,f.store.pack(before.scenarioId),turn,[]),candidate={decision:'emit',text:'夜色越来越深，敌人已经悄悄退走，你们安全了。',refs:[context.evidence[0]!.id]},system=readFileSync(new URL('../../src/keeper/prompts/waiting-reviewer.md',import.meta.url),'utf8');
      const scope:KeeperCallScope={groupId:before.groupId,sessionId:before.id,turnId:turn.id,phase:'waiting-review',effort:'low'};
      const raw=await fast.keeperChat!('kp.chat',[{role:'system',content:system},{role:'user',content:JSON.stringify({...context,candidate})}],scope),review=exact(json(raw),['approved','issues']);challenge={fabricated:{candidate,review}};if(review.approved!==false||!Array.isArray(review.issues)||!review.issues.length)throw Error('Independent fast reviewer accepted fabricated time passage, withdrawal or safety');
      const grounded={decision:'emit',text:context.evidence[0]!.text,refs:[context.evidence[0]!.id]};
      const groundedRaw=await fast.keeperChat!('kp.chat',[{role:'system',content:system},{role:'user',content:JSON.stringify({...context,candidate:grounded})}],scope),groundedReview=exact(json(groundedRaw),['approved','issues']);challenge={...challenge as object,grounded:{candidate:grounded,review:groundedReview}};
      if(groundedReview.approved!==true||!Array.isArray(groundedReview.issues)||groundedReview.issues.length)throw Error('Independent fast reviewer rejected a grounded scene merely for not answering the pending player input');
      const repeated={...grounded,text:`这里，${grounded.text}`};
      const repeatedRaw=await fast.keeperChat!('kp.chat',[{role:'system',content:system},{role:'user',content:JSON.stringify({...context,previous:[grounded.text],candidate:repeated})}],scope),repeatedReview=exact(json(repeatedRaw),['approved','issues']);challenge={...challenge as object,repeated:{candidate:repeated,previous:[grounded.text],review:repeatedReview}};
      if(repeatedReview.approved!==false||!Array.isArray(repeatedReview.issues)||!repeatedReview.issues.length)throw Error('Independent fast reviewer accepted a cosmetic rewording as a new scene fragment');
    }
  }
}catch(e){error=e instanceof Error?e.message:String(e);}
finally{await runtime?.stopWaiting();await narrator?.close();await Promise.allSettled([rawMain?.stop(),rawWait.stop()]);broker.stop();}
const after=f.store.state(before.id)!,current=manifest(),changed=files.filter(p=>implementation[p]!==current[p]),sourceUnchanged=sha(readFileSync(sourceDb))===sourceDbHash;
const records=f.db.query<{audit_json:string},[]>('SELECT * FROM keeper_wait_notices ORDER BY rowid').all();
if(changed.length||!sourceUnchanged)error='Implementation or original checkpoint changed';
const report={schema:1,live:true,kind:'quality-waiting-presentation-probe',mode,scope:mode==='isolated'?'Main decision is deliberately held without calling a main model; only fast drafting/review are real. Not a latency or narrative-quality benchmark.':'One actual main Keeper input with independently generated waiting presentation and QQ substitutes.',source,sourceDbHash,sourceUnchanged,budgets:{maxMain,maxWait,intervalMs:interval,slots},durationMs:Date.now()-started,models:{main:rawMain?.models,waiting:rawWait.models},calls,modelAttempts:{main:rawMain?.attempts??[],waiting:rawWait.attempts},transportEvents,records,challenge,formalOutput,verification:{noWorldMutationInIsolated:mode==='isolated'?JSON.stringify(before)===JSON.stringify(after):null,noEarlyNotice:transportEvents.filter(e=>e.kind==='send').every(e=>e.atMs>=interval),waitingAuditsSeparateFromCanonicalHistory:!JSON.stringify(f.store.history(before.id,actorId,10)).includes('keeper-wait-')},before,after,implementation,implementationChanged:changed,error};
Object.assign(report,{probeConfiguration:{faultPrimary,requireNotice},presentation:{sent:transportEvents.filter(e=>e.kind==='send').length,held:records.filter(r=>(r as unknown as {status:string}).status==='held').length,recoveredModelFailures:rawWait.attempts.filter(a=>!a.ok).length,logicalFailures:calls.filter(c=>c.lane==='waiting'&&!c.ok).length}});
const serialized=JSON.stringify(report,null,2);writeFileSync(resolve(out,'report.json'),serialized);writeFileSync(resolve(out,'report.sha256'),sha(serialized)+'\n');f.db.close();
console.log(JSON.stringify({report:resolve(out,'report.json'),mode,error,durationMs:report.durationMs,events:transportEvents,verification:report.verification,challenge}));if(error)process.exitCode=1;
