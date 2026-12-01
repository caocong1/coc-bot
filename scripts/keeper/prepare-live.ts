/** Exercises real source compilation and independent provenance review, without QQ or production writes. */
import { Database } from 'bun:sqlite';
import { mkdirSync, readFileSync, realpathSync } from 'fs';
import { resolve, basename, relative, isAbsolute, dirname } from 'path';
import { createHash } from 'crypto';
import { createAgentKeeperClient } from '../../src/keeper/AgentKeeperClient';
import { compileScenario, scenarioHash } from '../../src/keeper/scenario';
import { DEMO_SCENARIO } from '../../src/keeper/demo';
import { keeperChat, type KeeperModelClient } from '../../src/keeper/model';
import { json, record } from '../../src/keeper/validation';
import { withKeeperRuleEvidence } from '../../src/keeper/rule-evidence';
import { replayPreparationDraft } from './preparation-replay';
import { KeeperRuleLibrary } from '../../src/keeper/RuleLibrary';
import { loadBrokerConfig,startLocalWorkerBroker } from '../../src/chat/harness/LocalWorkerBroker';
import { LocalWorkerClient } from '../../src/chat/harness/LocalWorkerClient';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';

if(!process.argv.includes('--live'))throw new Error('Explicit --live required for model calls');
const out=resolve(process.argv.find(a=>a.startsWith('--output='))?.slice(9)??`tmp/keeper-prepare-${Date.now()}`);
const sourcePath=process.argv.find(a=>a.startsWith('--source='))?.slice(9);
let sources=DEMO_SCENARIO.sources,title=DEMO_SCENARIO.title;
if(sourcePath){const path=realpathSync(sourcePath),root=realpathSync('data/knowledge/raw'),rel=relative(root,path);if(rel.startsWith('..')||isAbsolute(rel))throw new Error('Only already imported local scenario texts are accepted');const raw=readFileSync(path,'utf8');if(raw.length>100000)throw new Error('Source exceeds complete-module budget');sources=[];for(let i=0;i<raw.length;i+=6000)sources.push({id:`module-${i/6000+1}`,document:basename(path),text:raw.slice(i,i+6000)});title=process.argv.find(a=>a.startsWith('--title='))?.slice(8)??basename(path);}
const moduleSourceHash=createHash('sha256').update(JSON.stringify(sources)).digest('hex');if(sourcePath)sources=withKeeperRuleEvidence(sources);
const adjudicationsPath=process.argv.find(a=>a.startsWith('--adjudications='))?.slice(16);
if(adjudicationsPath){const path=realpathSync(adjudicationsPath),rel=relative(realpathSync('tmp'),path);if(isAbsolute(rel)||rel.startsWith('..'))throw Error('Operator adjudications must be isolated under tmp');const text=readFileSync(path,'utf8');if(!text.trim()||text.length>8000)throw Error('Adjudications outside explicit budget');sources.push({id:'evaluation-adjudications',document:'操作者在骰前固定的演练裁定（不是模组原文）',text});}
const rulesQuery=process.argv.find(a=>a.startsWith('--rules='))?.slice(8);if(rulesQuery){if(rulesQuery.length>200)throw Error('Rules query too long');const rules=new KeeperRuleLibrary().retrieve(rulesQuery);if(!rules.length)throw Error('No imported rule evidence found');for(const source of rules)if(!sources.some(s=>s.id===source.id))sources.push(source);}
const repairPath=process.argv.find(a=>a.startsWith('--repair-from='))?.slice(14);let seed:{candidate:Record<string,unknown>;issues:string[];reviewOnly?:boolean}|undefined;
if(repairPath){
  const visited=new Set<string>(),allowed=[moduleSourceHash,createHash('sha256').update(JSON.stringify(sources)).digest('hex')];
  const replay=(path:string):{candidate:Record<string,unknown>;issues:string[];reviewOnly?:boolean}=>{
    const absolute=realpathSync(path),rel=relative(realpathSync('tmp'),absolute);if(rel.startsWith('..')||isAbsolute(rel)||visited.has(absolute)||visited.size>=8)throw new Error('Repair lineage outside isolated reports or cyclic');visited.add(absolute);
    const old=JSON.parse(readFileSync(absolute,'utf8'));if(!old.live||!allowed.includes(old.moduleSourceHash??old.sourceHash))throw new Error('Repair source hash mismatch');
    const base=!old.result?.pack&&old.repairedFrom?replay(old.repairedFrom):undefined;
    const candidate=old.result?.pack??replayPreparationDraft(old.calls,base?.candidate);if(!candidate)throw new Error('No recoverable draft');
    const review=old.calls.filter((c:any)=>c.feature==='kp.guardrail'&&c.ok&&c.output).map((c:any)=>json(c.output)).at(-1);
    const lastDraft=old.calls.findLastIndex((c:any)=>c.feature==='kp.opening'&&c.ok&&c.output&&!c.output.includes('missing_base_scenario'));
    const lastReview=old.calls.findLastIndex((c:any)=>c.feature==='kp.guardrail'&&c.ok&&c.output);
    return {candidate,issues:review?.issues?.length?review.issues:base?.issues??['修复结构，提交完整独立来源审查'],reviewOnly:lastDraft>lastReview};
  };
  seed=replay(repairPath);
  if(process.argv.includes('--audit-mechanics')){seed.reviewOnly=false;seed.issues.push('机械补审：补齐有固定主体数据的NPC combat、chase/体格及skills；基础闪避和预先冻结的单次攻击裁定可依coc7-rule-preparation补齐并明确keeperNotes。不能因没有专门闪避就遗漏吞噬者/僵尸等已有HP、攻击、伤害的整个combat。原文要求的记忆、感知不可凭主持偏好替代骰子。特殊防御须编码combat.resistance，不只备注。未知主属性不取平均。引用转换/基础伴随资料，不归给模组原文。区分死亡档案和活人；公开name不得包含伪装怪物身份。');}
  if(process.argv.includes('--audit-structure')){seed.reviewOnly=false;seed.issues.push('线索披露粒度补审：不同动作/不同条件才能接触的内容应拆成独立clue，例如接听来电与尝试回拨的结果不能在第一个动作时全部揭示；不能增加新证据、提示或强制路线，原文完整保留。');}
  const issuesPath=process.argv.find(a=>a.startsWith('--issues='))?.slice(9);
  if(issuesPath){const text=readFileSync(issuesPath,'utf8');if(text.length>8000)throw Error('Operator audit exceeds budget');seed.reviewOnly=false;seed.issues.push(text);}
}
mkdirSync(out,{recursive:true});
const brokerPort=Number(process.argv.find(a=>a.startsWith('--broker-port='))?.slice(14)??18282);if(!Number.isInteger(brokerPort)||brokerPort<1024||brokerPort>65535)throw Error('Invalid temporary broker port');
const brokerConfig=process.argv.includes('--local-broker')?{...loadBrokerConfig(resolve(out,'broker')),port:brokerPort}:null;
const broker=brokerConfig?startLocalWorkerBroker(brokerConfig):null;
const provider=brokerConfig?new LocalWorkerClient({...loadHarnessConfig(out),brokerUrl:`http://127.0.0.1:${brokerPort}`,tokenFile:brokerConfig.tokenFile}):undefined;
const db=new Database(resolve(out,'prepare.db')),ai=createAgentKeeperClient(db,3000,{maxRequests:8,provider});
const controller=new AbortController(),timer=setTimeout(()=>controller.abort(new Error('备团演练超时')),480_000);
const calls:Array<{feature:string;durationMs:number;ok:boolean;output?:string}>=[];
const client:KeeperModelClient={
  chat:ai.chat.bind(ai),streamChat:ai.streamChat.bind(ai),embed:ai.embed.bind(ai),generateImage:ai.generateImage.bind(ai),optimizeImagePrompt:ai.optimizeImagePrompt.bind(ai),
  keeperChat:async(feature,messages,scope)=>{
    if(calls.length>=6)throw new Error('备团演练最多六个模型请求');
    const row:{feature:string;durationMs:number;ok:boolean;output?:string}={feature,durationMs:0,ok:false};calls.push(row);const start=Date.now();
    try {const result=await keeperChat(ai,ai.models.openingModel,feature,messages,scope);row.ok=true;row.output=result;return result;}
    finally{row.durationMs=Date.now()-start;await Bun.write(resolve(out,'calls-progress.json'),JSON.stringify(calls,null,2));console.log(`[Keeper prepare] ${feature} ${row.ok?'ok':'failed'} ${row.durationMs}ms`);}
  },
};
const started=Date.now();let error:string|null=null,result:Awaited<ReturnType<typeof compileScenario>>|undefined;
try {result=await compileScenario(client,ai.models.openingModel,title,sources,Date.now()+480_000,{groupId:990003,signal:controller.signal},seed);}
catch(e){error=e instanceof Error?e.message:String(e);}
finally{clearTimeout(timer);controller.abort(new Error('演练结束'));await ai.stop();db.close();broker?.stop();}
const report={schema:1,live:true,title,sourcePath:sourcePath?resolve(sourcePath):null,moduleSourceHash,repairedFrom:repairPath?resolve(repairPath):null,startedAt:new Date(started).toISOString(),durationMs:Date.now()-started,models:ai.models,calls,modelAttempts:ai.attempts,error,sourceHash:createHash('sha256').update(JSON.stringify(sources)).digest('hex'),packHash:result?scenarioHash(result.pack):null,result,limitations:[sourcePath?'Complete operator-imported text plus explicit companion rule evidence; conversion requires independent source review.':'Original synthetic source material; not a licensed long campaign module.','No production configuration changes or QQ messages.']};
const content=JSON.stringify(report,null,2);await Bun.write(resolve(out,'report.json'),content);await Bun.write(resolve(out,'report.sha256'),createHash('sha256').update(content).digest('hex'));
console.log(JSON.stringify({error,calls:calls.length,durationMs:report.durationMs,report:resolve(out,'report.json')}));if(error)process.exitCode=1;
