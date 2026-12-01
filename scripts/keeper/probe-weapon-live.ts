/** One explicit held-object action on a copy of a real chase checkpoint; not a narrative-quality trial. */
import {copyFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'fs';
import {resolve} from 'path';
import {createHash} from 'crypto';
import {fixture,acknowledge} from './fixtures';
import {KeeperRuntime} from '../../src/keeper/runtime';
import {createAgentKeeperClient} from '../../src/keeper/AgentKeeperClient';
import {CharacterStore} from '../../src/commands/sheet/CharacterStore';
import {ModeResolver} from '../../src/runtime/ModeResolver';
import {loadBrokerConfig,startLocalWorkerBroker} from '../../src/chat/harness/LocalWorkerBroker';
import {LocalWorkerClient} from '../../src/chat/harness/LocalWorkerClient';
import {loadHarnessConfig} from '../../src/chat/harness/HarnessConfig';
import type {KeeperModelClient} from '../../src/keeper/model';
import type {TurnPlan} from '../../src/keeper/transaction';

const args=process.argv.slice(2),option=(name:string,fallback='')=>args.find(a=>a.startsWith(`--${name}=`))?.slice(name.length+3)??fallback;
if(!args.includes('--live'))throw Error('Explicit --live required');
const budget=Number(option('max-calls')),port=Number(option('broker-port','18281'));
if(!Number.isInteger(budget)||budget<2||budget>60||!Number.isInteger(port)||port<1024||port>65535)throw Error('Explicit call budget and valid temporary port required');
const source=resolve(option('snapshot')),out=resolve(option('output'));
if(!option('snapshot')||!option('output')||source===out||existsSync(out))throw Error('Use an existing live checkpoint and a new output directory');
const prior=JSON.parse(readFileSync(resolve(source,'report.json'),'utf8'));
if(!prior.live||prior.error||prior.finalState?.status!=='running')throw Error('Checkpoint must be a completed live invocation with a running campaign');
const sha=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
const sourceDb=resolve(source,'simulation.db'),sourceHash=sha(readFileSync(sourceDb));
mkdirSync(out,{recursive:true});copyFileSync(sourceDb,resolve(out,'simulation.db'));
const f=fixture(resolve(out,'simulation.db')),before=f.store.state(prior.finalState.id)!;
const chase=before?.chase,pending=chase?.pendingCombat?.pending,actorId=pending?.targetUserId??Number(chase?.order[chase.index]?.slice(3));
const pc=before?.players.find(p=>p.userId===actorId),participant=chase?.participants.find(p=>p.id===`pc:${actorId}`);
const opponent=pending?chase?.participants.find(p=>p.id===pending.attackerId):chase?.participants.find(p=>p.id.startsWith('npc:')&&p.side!==participant?.side&&p.position===participant?.position&&p.status==='active');
if(!before||!chase||!pc||!participant||!opponent||!pending&&!chase.order[chase.index]?.startsWith('pc:')||pc.hp<=0||pc.inventory.filter(x=>x==='手电筒').length!==1||pc.weapons?.some(w=>w.name==='手电筒'))throw Error('Probe needs a healthy current PC with one actual unregistered flashlight and an adjacent real opponent');
const label=`对手${chase.participants.filter(p=>p.id.startsWith('npc:')).findIndex(p=>p.id===opponent.id)+1}`;
const text=pending?'我握紧手里的手电筒，把它当短棍横砸眼前扑来的东西，用手电筒反击这一击。':`我握紧手里的手电筒，把它当短棍，横砸贴在身边的${label}的手臂。`;
const files=[...new Bun.Glob('src/keeper/**/*.ts').scanSync('.'),...new Bun.Glob('src/keeper/prompts/*.md').scanSync('.'),'scripts/keeper/probe-weapon-live.ts'];
const manifest=()=>Object.fromEntries(files.map(p=>[p,sha(readFileSync(p))])),implementation=manifest();
const config={...loadBrokerConfig(resolve(out,'broker')),port},broker=startLocalWorkerBroker(config);
const provider=new LocalWorkerClient({...loadHarnessConfig(out),brokerUrl:`http://127.0.0.1:${port}`,tokenFile:config.tokenFile});
const ai=createAgentKeeperClient(f.db,3000,{maxRequests:budget,provider});
const calls:Array<{phase?:string;turnId?:string;durationMs:number;ok:boolean;output?:string}>=[];
const client:KeeperModelClient={keeperProtocol:'transaction',chat:ai.chat.bind(ai),embed:ai.embed.bind(ai),streamChat:ai.streamChat.bind(ai),generateImage:ai.generateImage.bind(ai),optimizeImagePrompt:ai.optimizeImagePrompt.bind(ai),keeperAttempts:ai.keeperAttempts.bind(ai),keeperChat:async(feature,messages,scope)=>{
  const call={phase:scope?.phase,turnId:scope?.turnId,durationMs:0,ok:false,output:undefined as string|undefined};calls.push(call);const start=Date.now();
  try{call.output=await ai.keeperChat(feature,messages,scope);call.ok=true;return call.output;}finally{call.durationMs=Date.now()-start;console.log(JSON.stringify({phase:call.phase,ms:call.durationMs,ok:call.ok}));}
}};
const runtime=new KeeperRuntime({db:f.db,aiClient:client,aiConfig:ai.models,store:new CharacterStore(f.db),modeResolver:new ModeResolver()});
const started=Date.now(),turnId=`keeper-input:${before.id}:held-object-probe`;let output:unknown,error:string|null=null,responseMs=0;
try{const reply=await runtime.input(before.groupId,actorId,text,'action','held-object-probe');acknowledge(reply);output={text:reply.text,privateMessages:reply.privateMessages};if(f.store.turn(turnId)?.status!=='committed')throw Error(f.store.turn(turnId)?.error??'Held-object action did not commit');}
catch(e){error=e instanceof Error?e.message:String(e);}
finally{responseMs=Date.now()-started;await ai.stop();broker.stop();}
const after=f.store.state(before.id)!,approved=f.store.approvedPlan(turnId),plan=approved?.plan as TurnPlan|undefined,weapon=after.players.find(p=>p.userId===actorId)?.weapons?.find(w=>w.name==='手电筒');
const methodUsed=plan?.rule?.tool==='chase_defend'?plan.rule.args.weapon==='手电筒':plan?.rule?.tool==='chase_round'&&Array.isArray(plan.rule.args.actions)&&plan.rule.args.actions.some(a=>a.actorId===`pc:${actorId}`&&a.weapon==='手电筒'&&a.action==='attack');
const registered=!!weapon?.itemProfile&&plan?.preparations.some(p=>p.type==='weapon_profile'&&p.userId===actorId&&p.item==='手电筒');
if(!error&&(!methodUsed||!registered))error='Action committed without the requested held-object method and prior registration';
const current=manifest(),changed=files.filter(p=>implementation[p]!==current[p]),sourceUnchanged=sha(readFileSync(sourceDb))===sourceHash;
if(changed.length||!sourceUnchanged)error='Probe implementation or original checkpoint changed';
const report={schema:1,live:true,kind:'focused-held-object-method-probe',scope:'Explicit operator PC action on a copy of a real checkpoint, not a blind player or narrative-quality trial',source,sourceDbSha256:sourceHash,sourceUnchanged,maxCalls:budget,durationMs:Date.now()-started,responseMs,durationIncludesCleanup:true,models:ai.models,input:{actorId,text,turnId},output,calls,modelAttempts:ai.attempts,approvedPlan:plan,receipts:f.store.receipts(turnId),trace:JSON.parse(f.db.query<{trace_json:string},[string]>('SELECT trace_json FROM keeper_turns WHERE id=?').get(turnId)?.trace_json??'[]'),verification:{methodUsed,registered,weapon},before,after,implementation,implementationChanged:changed,error};
const serialized=JSON.stringify(report,null,2);writeFileSync(resolve(out,'report.json'),serialized);writeFileSync(resolve(out,'report.sha256'),sha(serialized)+'\n');f.db.close();
console.log(JSON.stringify({report:resolve(out,'report.json'),error,durationMs:report.durationMs,verification:report.verification}));if(error)process.exitCode=1;
