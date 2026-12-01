import { createHash } from 'crypto';
import type { FeatureId } from '../ai/providers/types';
import { contextScenario, contextState, recentWithin } from './context';
import { handoutDirectory, resolveHandout } from './handouts';
import { receiptPresentation } from './presentation';
import { parseProposal, preparedState, reduceTurn, validateDraft, visibleView } from './reducer';
import {meleeProfileNote} from './melee-equipment';
import { applyReceipt, makeRuleReceipt, secureRandom, type Random } from './rules';
import { parseReview } from './review';
import type { KeeperStore } from './store';
import type { KeeperDraft, KeeperInput, KeeperOperation, KeeperProposal, KeeperState, KeeperTurn, KeeperTurnEffect, ScenarioPack, SourceBlock, ToolReceipt } from './types';
import { canonical, exact, integer, json, list, oneOf, record, str, strings,transactionObject } from './validation';
import { seedWorld, worldContext } from './world/kernel';
import type { WorldEvent } from './world/types';
import { readWorldCurrent } from './world/read';
import { needsWorldTurn,physicallyIncapacitated } from './aftermath';
import { KEEPER_QUALITY } from './policy';
import { chaseActionBudget } from './chase';

interface Branch {proposal:KeeperProposal;draft:KeeperDraft;effects?:KeeperTurnEffect[]}
class ReviewUnavailable extends Error {}
export interface TurnPlan {
  preparations:Array<Extract<KeeperOperation,{type:'move'|'time'|'weapon_profile'|'world'|'chase_extend'}>>;
  rule:null|{tool:string;args:Record<string,unknown>};
  branches:Partial<Record<'default'|'success'|'failure'|'hit'|'counter'|'avoided',Branch>>;
}
const receiptOwnership={candidateUsedReceiptIds:'must-stay-empty',currentReceipts:'host-owned; attached after approval',historicalReceipts:'read-only evidence in recentMechanics; never re-execute or copy into usedReceiptIds'} as const;
export interface TransactionDependencies {
  store:KeeperStore;rng?:Random;tools:Record<string,string>;authorPrompt:string;reviewPrompt:string;promptHashes:Record<string,string>;
  combatIntentPrompt?:string;combatIntentReviewPrompt?:string;
  reuseApprovedDefensePlans?:boolean;
  call:(system:string,payload:unknown,feature:FeatureId,phase:string)=>Promise<string>;
  lookup:(query:string)=>Promise<SourceBlock[]>;
}

function combatScope(state:KeeperState):string {
  return createHash('sha256').update(canonical({scenarioId:state.scenarioId,worldRevision:state.world?.revision??null,players:state.players.map(p=>[p.userId,p.sceneId]),npcLocations:state.npcLocations??{},npcNotes:state.npcNotes})).digest('hex');
}

/** Bind a pending chase decision to the whole semantic snapshot, excluding its proof and storage version. */
function chaseScope(state:KeeperState):string {
  const snapshot=structuredClone(state);snapshot.version=0;if(snapshot.chase)delete snapshot.chase.continuation;
  return createHash('sha256').update(canonical(snapshot)).digest('hex');
}

/** Mechanical capability selection only. Story intent and pacing stay with the Keeper. */
export function transactionRuleTools(tools:Record<string,string>,state:KeeperState,input?:KeeperInput) {
  if(input?.kind==='world')return state.chase?{chase_round:tools.chase_round,chase_end:tools.chase_end}:{combat_act:tools.combat_act,combat_end:tools.combat_end};
  if(input&&['opening','hint','recap'].includes(input.kind))return {};
  return Object.fromEntries(Object.entries(tools).filter(([name])=>{
    if(['inspect','source','scene','history','recall','handouts','rules_lookup','prepare_action','propose'].includes(name))return false;
    if(name==='resolve_failure'&&!Object.keys(state.offers).length)return false;
    if(state.chase)return !name.startsWith('combat_')&&!['chase_start','check','medical_round','harm'].includes(name);
    if(state.combat)return !name.startsWith('chase_')&&!['combat_start','medical_round','harm'].includes(name);
    return !(name.startsWith('combat_')&&name!=='combat_start')&&!(name.startsWith('chase_')&&name!=='chase_start');
  }));
}

function usedRuleContracts(plan:TurnPlan,tools:Record<string,string>) {
  const names=new Set([...(plan.rule?[plan.rule.tool]:[]),...Object.values(plan.branches).flatMap(b=>b?.effects?.map(e=>e.tool)??[])]);
  return Object.fromEntries([...names].map(name=>[name,tools[name]]));
}

export function parseTurnPlan(value:unknown,state:KeeperState,input:KeeperInput,tools:Record<string,string>,legacyNpcEffects=false):TurnPlan {
  if(input.kind==='world'&&(input.origin!=='host'||!needsWorldTurn(state)))throw Error('世界事务只能来自实际NPC先攻、没有待定防御的宿主队列');
  const o=exact(value,['preparations','rule','branches'],'turn transaction');
  const preparations=parseProposal({beat:{kind:'wait',tension:0,reason:'准备',spotlight:[input.actorId]},operations:o.preparations,usedReceiptIds:[],continuity:'检定前准备'},state).operations;
  if(preparations.some(op=>!['move','time','weapon_profile','world','chase_extend'].includes(op.type)||op.type==='world'&&op.changes.some(c=>c.kind!=='transfer'||c.fromId!==`pc:${input.actorId}`||!c.toId.startsWith('place:'))))throw new Error('准备只允许实际准备或中性的前路延伸');
  if(input.kind==='world'&&preparations.some(op=>op.type!=='chase_extend'))throw Error('世界事务不能准备PC的行动，只可延伸中性路线资料');
  let rule:TurnPlan['rule']=null,ruleAlias:unknown;
  if(o.rule!==null) {
    const r=exact(o.rule,['tool','args']);const tool=str(r.tool);
    if(!Object.hasOwn(tools,tool)||['inspect','source','scene','history','recall','handouts','rules_lookup','prepare_action','propose'].includes(tool))throw new Error('不是可结算的规则工具');
    ruleAlias=record(r.args).key;const args:Record<string,unknown>={...record(r.args),key:'rule'};
    if(['opening','hint','recap'].includes(input.kind))throw new Error('当前输入不能执行规则');
    if(['push','luck','accept'].includes(input.kind)) {
      if(tool!=='resolve_failure'||args.choice!==input.kind)throw new Error('必须处理玩家已明确选择的失败选项');
    } else if(tool==='resolve_failure')throw new Error('需要玩家明确选择接受/孤注一掷/幸运');
    if(tool==='check'&&state.combat)throw new Error('战斗不能通过普通check旁路');
    rule={tool,args};
  }
  if(['push','luck','accept'].includes(input.kind)&&rule?.tool!=='resolve_failure')throw new Error('不能忽略已选择的失败结算');
  const observingWorld=input.kind==='world'&&!!state.combat&&state.players.some(p=>!physicallyIncapacitated(p));
  if(input.kind==='world'){
    if(state.chase){if(!rule||!['chase_round','chase_end'].includes(rule.tool)||rule.tool==='chase_round'&&(!Array.isArray(rule.args.actions)||rule.args.actions.some((a:unknown)=>!String(record(a).actorId).startsWith('npc:'))))throw Error('追逐宿主事务只能按实际先攻处理NPC动作，不能代PC防御或行动');}
    else if(rule? !['combat_act','combat_end'].includes(rule.tool)||rule.tool==='combat_act'&&!(observingWorld?['attack','maneuver','challenge','recover','finish','execute','maintain','release_bite','wait','move']:['finish','execute','maintain','release_bite','wait','move']).includes(String(rule.args.action)):!observingWorld)throw Error('世界事务只能结算当前NPC来源明确的实际行动，不能替PC行动或防御');
  }
  if(preparations.length&&(!rule||!['action','world'].includes(input.kind)))throw new Error('无规则的移动直接写入operations；只有行动裁定可准备');
  const branches:TurnPlan['branches']={};
  for(const [name,value] of Object.entries(exact(o.branches,['default','success','failure','hit','counter','avoided'],'branches'))) {
    const b=exact(value,['proposal','draft','effects'],`branches.${name}`);
    if(Object.hasOwn(record(b.proposal,`branches.${name}.proposal`),'effects'))throw Error(`branches.${name}.proposal.effects 层级错误：effects须放在 branches.${name}.effects，与proposal、draft同级；保留内容修订后仍须审查，宿主不自动移动、丢弃或执行`);
    const proposal=parseProposal(b.proposal,state);
    if(rule&&proposal.operations.some(op=>op.type==='weapon_profile'))throw Error('有规则裁定时，武器资料须在preparations内先冻结，不能在结果后登记');
    if(rule&&proposal.operations.some(op=>op.type==='chase_extend'))throw Error('有规则裁定时，前路须在preparations内先冻结，不能在结果后补图');
    for(const op of proposal.operations)if((op.type==='reveal'||op.type==='read_clue')&&op.checkId&&op.checkId===ruleAlias)op.checkId='$rule';
    if(proposal.usedReceiptIds.length)throw new Error('宿主负责填入真实回执，不得自填usedReceiptIds');
    if(rule?.tool==='combat_act'&&rule.args.action==='move'&&(preparations.some(o=>o.type==='move'||o.type==='time')||proposal.operations.some(o=>o.type==='move'||o.type==='time'||o.type==='npc_move'&&`npc:${o.npcId}`===state.combat?.order[state.combat.index])))throw Error('战斗移动已由回执登记并支付整次行动，不能叠加转场或时间重复收费');
    const d=exact(b.draft,['publicText','publicFromObservation','privateTexts']);
    const observed=(value:unknown,audience:'all'|number)=>{const op=proposal.operations[integer(value,0,proposal.operations.length-1,'observation index')];if(op?.type==='read_clue'){if(audience!==input.actorId)throw Error('部分阅读只对实际阅读者本人可见，不能提升私人权限');return op.text;}if(op?.type!=='observe'||(audience==='all'?op.audience!=='all':op.audience!=='all'&&!op.audience.includes(audience)))throw Error('正文引用必须指向本分支内对该读者可见的observe，不能提升私人权限');return op.text;};
    if(d.publicText!==undefined&&d.publicFromObservation!==undefined&&(typeof d.publicText!=='string'||d.publicText.trim()!==''))throw Error('publicText与publicFromObservation只能选一个');
    const publicText=d.publicFromObservation===undefined?d.publicText:observed(d.publicFromObservation,'all');
    if(typeof publicText!=='string')throw new Error('publicText必须是字符串');
    const draft:KeeperDraft={publicText:publicText.trim(),privateTexts:list(d.privateTexts,'privateTexts',20).map(v=>{
      const p=exact(v,['userId','text','fromObservation']),userId=integer(p.userId,1,Number.MAX_SAFE_INTEGER);if(p.text!==undefined&&p.fromObservation!==undefined)throw Error('私人text与fromObservation只能选一个');return {userId,text:str(p.fromObservation===undefined?p.text:observed(p.fromObservation,userId),'private text',4500)};
    })};
    const effects=b.effects===undefined?undefined:list(b.effects,'effects',12).map((value,index)=>{
      const e=exact(value,['tool','args','targetId','when']);const args:Record<string,unknown>={...record(e.args),key:`effect-${index}`};
      const targetId=e.targetId===undefined?input.actorId:integer(e.targetId,1,Number.MAX_SAFE_INTEGER);
      if(!state.players.some(p=>p.userId===targetId))throw new Error('后续效果对象不在团内');
      if(['opening','hint','recap'].includes(input.kind))throw new Error('当前输入不能产生数值后续效果');
      const tool=oneOf(e.tool,['harm','sanity','insanity_bout','combat_act']),when=oneOf(e.when??'always',['always','alive','insanity_pending','npc_turn']);
      if(state.chase&&tool==='harm')throw Error('追逐不能用harm后续旁路实际攻击、持续咬伤、行动点与本轮计数');
      if(tool==='combat_act'&&(when!=='npc_turn'||!['attack','maneuver','maintain','release_bite','challenge','finish','execute',...(input.kind==='world'?['wait']:[])].includes(String(args.action))))throw new Error('后续战斗仅允许npc_turn条件下NPC自己的合法行动，wait只限宿主NPC事务；PC事务不必硬塞NPC wait，提交后将按实际先攻自动排入world');
      if(tool==='combat_act'&&!legacyNpcEffects){const npcs=state.combat?.order.filter(id=>id.startsWith('npc:')).map(id=>id.slice(4))??(rule?.tool==='combat_start'?strings(rule.args.npcIds):[]);if(args.npcId===undefined&&npcs.length===1)args.npcId=npcs[0];if(args.npcId===undefined)throw Error('多NPC后续动作须用args.npcId绑定具体执行者（原ID，不带npc:）');if(!npcs.includes(str(args.npcId)))throw Error('后续npcId不在本场参与者中');}
      return {tool,args,targetId,when};
    });
    validateDraft(draft,state);branches[name as keyof typeof branches]={proposal,draft,...(effects?{effects}:{})};
    if(proposal.operations.some(op=>op.type==='npc_move'&&state.combat?.order.includes(`npc:${op.npcId}`)))throw Error('不能借世界事务让参战NPC免费越过先攻移动；参战者须用combat_act move支付本人行动');
    if(proposal.operations.some(op=>op.type==='npc_move'&&state.chase?.participants.some(p=>p.id===`npc:${op.npcId}`)))throw Error('参追NPC只能按追逐路线与实际行动点移动，不能用绝对转场旁路');
    if(input.kind==='world'){
      if(!observingWorld&&(draft.publicText||draft.privateTexts.length))throw Error('失能后的幕后事务不向PC生成透视正文，由宿主追加实际机械结果');
      const permitted=['world','npc','npc_move','clock_active','clue_status','thread',...(observingWorld?['observe']:[])];
      if(proposal.operations.some(op=>!permitted.includes(op.type)))throw Error('世界事务不能替PC移动、拿物品、选择结局或令失能者主动观察');
      const readers=new Set<number>();for(const op of proposal.operations)if(op.type==='observe'){const ids=op.audience==='all'?state.players.map(p=>p.userId):op.audience;if(ids.some(id=>physicallyIncapacitated(state.players.find(p=>p.userId===id)!)))throw Error('NPC世界事务不能令失能者知晓新观察');ids.forEach(id=>readers.add(id));}
      if(observingWorld){
        if(draft.publicText&&(readers.size!==state.players.length||new Set(state.players.map(p=>p.sceneId)).size!==1))throw Error('分线NPC正文须按实际观察读者私发，不能全群透视');
        if(draft.privateTexts.some(p=>!readers.has(p.userId)))throw Error('NPC正文须有对应读者的实际观察，不能只在私信新增分线事实');
      }
      if(effects?.some(e=>e.tool!=='combat_act'&&(!observingWorld||!['sanity','insanity_bout'].includes(e.tool)||!readers.has(e.targetId??input.actorId))))throw Error('NPC世界效果仍须真实行动；理智仅限有实际观察的清醒读者，不凭空加伤害');
      if(!rule&&(!effects?.length||effects.some(e=>!['sanity','insanity_bout'].includes(e.tool))||proposal.operations.some(op=>op.type!=='observe')))throw Error('无主规则的NPC事务只能处理实际观察触发的理智与发作，不能免费执行其他世界行动');
    }
  }
  const split=rule&&(['check','resolve_failure','medical_treat','npc_check','combat_task'].includes(rule.tool)||rule.tool==='combat_defend'&&!!state.combat?.pending?.challenge);
  const pending=state.combat?.pending??state.chase?.pendingCombat?.pending;
  const defensive=rule&&['combat_defend','chase_defend'].includes(rule.tool)&&pending&&!pending.firearm&&!pending.challenge;
  const variants=defensive&&Object.keys(branches).some(n=>['hit','counter','avoided'].includes(n));
  const expected=variants?(rule!.args.defense==='dodge'?['hit','avoided']:['hit','counter','avoided']):split?(input.kind==='accept'?['failure']:input.kind==='luck'?['success']:['success','failure']):['default'];
  if(Object.keys(branches).length!==expected.length||expected.some(n=>!branches[n as keyof typeof branches]))throw new Error(`需要且只需要分支：${expected.join(',')}`);
  return {preparations:preparations as TurnPlan['preparations'],rule,branches};
}

const choiceText='这次失败尚未结算后果。可用 .trpg accept 接受；.trpg push 新的做法 孤注一掷；.trpg luck 点数 使用幸运（大失败不可）。也可先讨论。';
/** Carry fact text once, with audience authority; do not duplicate the entire archive per reader. */
export function audienceManifest(state:KeeperState,pack:ScenarioPack) {
  const selected=recentWithin(state.facts,14_000);
  const own=(userId?:number)=>selected.filter(f=>f.audience==='all'||userId!==undefined&&f.audience.includes(userId)).map(f=>f.id);
  return {public:{sceneIds:new Set(state.players.map(p=>p.sceneId)).size===1?[state.players[0].sceneId]:[],knownFactIds:own()},private:state.players.map(p=>({userId:p.userId,sceneId:p.sceneId,knownFactIds:own(p.userId)})),factCount:state.facts.length,omittedFactCount:state.facts.length-selected.length};
}
function changeSet(before:KeeperState,after:KeeperState,baselineWorld=before.world) {
  const changes:Record<string,unknown>={};
  for(const key of Object.keys(after) as Array<keyof KeeperState>)if(canonical(before[key])!==canonical(after[key])){
    if(key==='players')changes.players=after.players.filter(p=>canonical(p)!==canonical(before.players.find(o=>o.userId===p.userId)));
    else if(key==='facts')changes.facts=after.facts.filter(f=>canonical(f)!==canonical(before.facts.find(o=>o.id===f.id)));
    else if(key==='beats')changes.beat=after.beats.at(-1);
    else if(key==='world'&&after.world){changes.world={revision:after.world.revision,nowSecond:after.world.nowSecond,entities:Object.values(after.world.entities).filter(e=>canonical(e)!==canonical(baselineWorld?.entities[e.id])),events:after.world.pendingEvents,tasks:Object.values(after.world.tasks).filter(t=>canonical(t)!==canonical(baselineWorld?.tasks[t.id])),knowledge:Object.fromEntries(Object.entries(after.world.knowledge).filter(([id,k])=>canonical(k)!==canonical(baselineWorld?.knowledge[id])))};}
    else changes[key]=after[key];
  }
  return changes;
}
function preparation(plan:TurnPlan,input:KeeperInput):ToolReceipt {
  return {id:`${input.id}:$preparation`,key:'$preparation',tool:'prepare_action',args:{key:'$preparation',operations:plan.preparations},result:{userId:input.actorId,text:plan.preparations.flatMap(op=>op.type==='weapon_profile'?[meleeProfileNote(op)]:[]).join('\n'),preparations:plan.preparations}};
}
export function executeTurnPlan(plan:TurnPlan,state:KeeperState,pack:ScenarioPack,input:KeeperInput,rng:Random,save?:(key:string,tool:string,args:Record<string,unknown>,generate:()=>ToolReceipt)=>ToolReceipt,extraRefs:string[]=[],worldEvents:WorldEvent[]=[],continuationOrigin=input.id) {
  const receipts:ToolReceipt[]=[];
  const add=(r:ToolReceipt,generate=()=>r)=>{const saved=save?save(r.key,r.tool,r.args,generate):generate();receipts.push(saved);return saved;};
  const staged=structuredClone(state);
  const journal=rng as Random&{position?:()=>number;seek?:(position:number)=>void};
  const ruleReceipt=(key:string,tool:string,args:Record<string,unknown>,actorId:number)=>{
    const generate=()=>{const r=makeRuleReceipt(tool,args,staged,{...input,actorId},pack,rng);if(journal.position)r.rngEnd=journal.position();return r;};
    const r=save?save(key,tool,args,generate):generate();if(r.rngEnd!==undefined)journal.seek?.(r.rngEnd);return r;
  };
  let ruled:ToolReceipt|undefined;
  if(plan.rule) {
    if(input.kind==='action'||input.kind==='world'&&plan.preparations.length>0) {
      const prep=add(preparation(plan,input));Object.assign(staged,preparedState(state,pack,input,[prep]));
    }
    // Do not generate the receipt before the store checks whether it already exists.
    const {tool,args}=plan.rule;
    const generate=()=>{
      let receipt:ToolReceipt;try{receipt=makeRuleReceipt(tool,args,staged,input,pack,rng);}catch(e){throw Error(`主规则 ${tool} 无法结算：${e instanceof Error?e.message:'未知规则错误'}`);}
      if(journal.position)receipt.rngEnd=journal.position();
      if(receipt.result.pending){receipt.result.pending.riskReviewed=true;receipt.result.pending.subjectClueIds=plan.branches.success?.proposal.operations.flatMap(o=>o.type==='reveal'||o.type==='read_clue'?[o.clueId]:[])??[];}
      return receipt;
    };
    ruled=save?save('rule',tool,args,generate):generate();if(ruled.rngEnd!==undefined)journal.seek?.(ruled.rngEnd);receipts.push(ruled);
    applyReceipt(staged,ruled);
  }
  const branchName=plan.branches.hit?ruled?.result.combatOutcome:plan.rule&&(['check','resolve_failure','medical_treat','npc_check','combat_task'].includes(plan.rule.tool)||plan.rule.tool==='combat_defend'&&!!state.combat?.pending?.challenge)?(ruled?.result.passed?'success':'failure'):'default';
  if(!branchName)throw Error('近战正文分支缺少宿主实际对抗结果');
  const branch=plan.branches[branchName];if(!branch)throw new Error('缺少已获批的结果分支');
  if(ruled?.result.pending&&branch.effects?.length)throw new Error('初次失败还在等玩家选择，不能提前执行失败后果');
  for(const [index,effect] of (branch.effects??[]).entries()) {
    const target=staged.players.find(p=>p.userId===(effect.targetId??input.actorId))!;
    const observedWorldSanity=input.kind==='world'&&['sanity','insanity_bout'].includes(effect.tool)&&branch.proposal.operations.some(op=>op.type==='observe'&&(op.audience==='all'||op.audience.includes(target.userId))&&(op.sceneId??staged.players.find(p=>p.userId===input.actorId)!.sceneId)===target.sceneId);
    if(target.sceneId!==staged.players.find(p=>p.userId===input.actorId)!.sceneId&&!observedWorldSanity)throw new Error('现场后续效果不能作用于远处分线玩家');
    if(effect.when==='alive'&&target.conditions.includes('死亡'))continue;
    if(effect.when==='insanity_pending'&&!target.conditions.some(c=>['临时疯狂：需要处理疯狂发作','不定性疯狂：需要处理疯狂发作'].includes(c)))continue;
    // An observer can faint. Resolve that encounter before declaring an attack,
    // rather than leave an incapable PC with a pending defense it cannot choose.
    if(['sanity','insanity_bout'].includes(effect.tool)&&(staged.combat?.pending||staged.chase?.pendingCombat?.pending))throw Error('理智与发作须先于攻击声明处理；先提交观察/SAN，再由原NPC先攻继续，不得令失能者承担待定防御');
    if(effect.when==='npc_turn'&&(!staged.combat||staged.combat.pending||!staged.combat.order[staged.combat.index]?.startsWith('npc:')))continue;
    if(effect.when==='npc_turn'&&continuationOrigin!==input.id&&staged.combat?.round!==state.combat?.round)continue;
    if(effect.when==='npc_turn'&&effect.args.npcId!==undefined&&staged.combat?.order[staged.combat.index]!==`npc:${effect.args.npcId}`)continue;
    if(effect.when==='npc_turn'&&['attack','finish','execute'].includes(String(effect.args.action))&&typeof effect.args.attackId==='string'){const id=staged.combat!.order[staged.combat!.index],profile=pack.npcs.find(n=>`npc:${n.id}`===id)?.combat?.profiles?.find(p=>p.id===effect.args.attackId);if(profile&&(staged.combat!.attacksUsed?.[id]?.[profile.id]??0)>=profile.perRound)continue;}
    if(effect.when==='npc_turn'&&typeof effect.args.targetId==='string'&&effect.args.targetId.startsWith('pc:')){const victim=staged.players.find(p=>`pc:${p.userId}`===effect.args.targetId),helpless=!!victim&&(victim.hp<=0||victim.conditions.some(c=>['昏迷','濒死','疯狂昏厥'].includes(c)));if(!victim||victim.conditions.includes('死亡')||(['finish','execute'].includes(String(effect.args.action))?!helpless:helpless)||effect.args.action==='execute'&&(victim.hp!==0||victim.armor>0))continue;}
    let r:ToolReceipt;try{r=ruleReceipt(`effect-${index}`,effect.tool,effect.args,target.userId);}catch(e){throw Error(`后续 effect-${index} (${effect.tool}) 无法结算：${e instanceof Error?e.message:'未知规则错误'}`);}receipts.push(r);applyReceipt(staged,r);
  }
  if(input.kind==='world'&&!plan.rule&&!receipts.length)throw Error('观察理智事务没有实际需要结算的效果，不能空转世界队列');
  const proposal=structuredClone(branch.proposal);proposal.usedReceiptIds=receipts.map(r=>r.id);
  for(const op of proposal.operations)if((op.type==='reveal'||op.type==='read_clue')&&op.checkId==='$rule')op.checkId=ruled?.id;
  const next=reduceTurn(state,pack,input,proposal,receipts,extraRefs,worldEvents);
  if(next.combat){
    delete next.combat.continuation;
    const used=new Set(receipts.map(r=>r.key)),remaining=(branch.effects??[]).filter(e=>e.tool==='combat_act'&&e.when==='npc_turn'&&typeof e.args.npcId==='string'&&!used.has(String(e.args.key)));
    if(next.combat.pending&&((branch.effects??[]).some(e=>e.tool==='combat_act')||plan.rule?.tool==='combat_act'))next.combat.continuation={originTurnId:continuationOrigin,round:next.combat.round,scopeHash:combatScope(next),effects:structuredClone(remaining)};
  }
  if(next.chase){
    const queue=next.chase.continuation;
    if(queue&&['chase_round','chase_defend'].includes(plan.rule?.tool??'')&&next.chase.pendingCombat?.pending?.declaredInTurn===input.id){queue.originTurnId=continuationOrigin;queue.scopeHash=chaseScope(next);}
    else delete next.chase.continuation;
  }
  const draft=structuredClone(branch.draft);
  const privateNarrativeIds=new Set(draft.privateTexts.map(p=>p.userId));
  for(const receipt of receipts) {
    if(receipt.tool==='prepare_action'){
      if(receipt.result.text){const own=draft.privateTexts.find(p=>p.userId===input.actorId);if(own)own.text=[receipt.result.text,own.text].join('\n\n');else draft.privateTexts.push({userId:input.actorId,text:receipt.result.text});}
      continue;
    }
    const choices=receipt.result.pending?.treatment&&(state.combat||state.chase)?'这次治疗失败尚未结算行动，可 .trpg accept 接受，或 .trpg luck 点数 使用即时幸运（大失败不可）；不能在同一行动追加孤注一掷。':choiceText;
    const body=receiptPresentation(receipt,state).text+(receipt.result.pending?`\n${choices}`:'');
    if(!body)continue;
    const recipient=receipt.tool==='combat_act'&&typeof receipt.args.targetId==='string'&&receipt.args.targetId.startsWith('pc:')?Number(receipt.args.targetId.slice(3)):receipt.result.userId;
    const privateResult=next.players.some(p=>p.sceneId!==next.players.find(p=>p.userId===input.actorId)!.sceneId)||privateNarrativeIds.has(recipient);
    if(privateResult) {
      const own=draft.privateTexts.find(p=>p.userId===recipient);
      if(own)own.text=[own.text,body].filter(Boolean).join('\n\n');else draft.privateTexts.push({userId:recipient,text:body});
    } else draft.publicText=[draft.publicText,body].filter(Boolean).join('\n\n');
  }
  const images=proposal.operations.flatMap(op=>op.type==='handout'?[resolveHandout(next,op.imageId,op.caption)]:[]);
  if(images.length)draft.images=images;
  validateDraft(draft,next);
  return {state:next,draft,receipts,proposal,branch:branchName};
}

function previewRandoms():Random[] {
  return [...[1,20,50,80,100].map(seed=>(min:number,max:number)=>Math.min(max,Math.max(min,seed))),...([false,true].map(invert=>{let i=0;return (min:number,max:number)=>(i++%2===0)!==invert?min:max;}))];
}
function effectSignature(effect:KeeperTurnEffect):string {const {key:_,...args}=effect.args;return canonical({...effect,args});}

/** Interpret a pure defensive response; all NPC authority comes from a committed approval. */
async function prepareCombatResponse(deps:TransactionDependencies,state:KeeperState,pack:ScenarioPack,turn:KeeperTurn):Promise<{plan:TurnPlan;audit:unknown}|null> {
  const chase=state.chase,combatQueue=state.combat?.continuation,chaseQueue=chase?.continuation;
  const pending=state.combat?.pending??chase?.pendingCombat?.pending,queue=chaseQueue??combatQueue,input=turn.input;
  if(!deps.combatIntentPrompt||!deps.combatIntentReviewPrompt||input.kind!=='action'||!pending||pending.challenge||pending.targetUserId!==input.actorId||!queue||queue.round!==(chase?.round??state.combat?.round)||queue.scopeHash!==(chase?chaseScope(state):combatScope(state)))return null;
  if(chase&&new Set(state.players.map(p=>p.sceneId)).size!==1)return null;
  const parent=deps.store.turn(queue.originTurnId);if(parent?.status!=='committed'||parent.sessionId!==state.id)return null;
  const origin=deps.store.approvedPlan(queue.originTurnId),proof=origin?.audit as {protocol?:string;review?:{approved?:boolean;issues?:unknown[]}}|undefined;
  if(proof?.protocol!=='transaction-v1'||proof.review?.approved!==true||proof.review.issues?.length)return null;
  const effects=combatQueue?.effects??[],actions=chaseQueue?.actions??[];
  if(chase){
    const rule=(origin!.plan as TurnPlan).rule,originals=rule?.tool==='chase_round'?rule.args.actions:rule?.tool==='chase_defend'?rule.args.following:undefined;
    if(!Array.isArray(originals)||actions.length>=originals.length||actions.length>16||actions.some(s=>!String(s.actorId).startsWith('npc:')||!chase.participants.some(p=>p.id===s.actorId)))return null;
    if(canonical(actions)!==canonical(originals.slice(originals.length-actions.length)))return null;
    const declared=record(originals[originals.length-actions.length-1]);
    if(declared.action!=='attack'||declared.actorId!==pending.attackerId||declared.targetId!==`pc:${pending.targetUserId}`||declared.attackId!==undefined&&declared.attackId!==pending.attackId)return null;
  }else{
    const originals=Object.values((origin!.plan as TurnPlan).branches).flatMap(b=>b?.effects??[]),signatures=new Map<string,number>();
    for(const effect of originals){const key=effectSignature(effect);signatures.set(key,(signatures.get(key)??0)+1);}
    if(effects.length>12)return null;
    for(const effect of effects){const key=effectSignature(effect),count=signatures.get(key)??0;if(effect.tool!=='combat_act'||effect.when!=='npc_turn'||typeof effect.args.npcId!=='string'||!count)return null;signatures.set(key,count-1);}
  }
  const actor=state.players.find(p=>p.userId===input.actorId)!;
  if(actor.hp<=0||actor.conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥','永久疯狂'].includes(c)))return null;
  const legalDefenses=pending.firearm?['dive','none']:['dodge','fight_back'];
  const material={input,actor:{name:actor.name,inventory:actor.inventory,weapons:actor.weapons?.map(w=>({name:w.name,firearm:w.firearm,dropped:w.dropped}))??[]},attack:{mode:pending.firearm?'firearm':pending.maneuver?'maneuver':'melee'},legalDefenses,
    ...(chase?{spatialContract:{unit:'chase-location',defensiveFootwork:'追逐position是整段地点，不是米或每一步；侧身、压低、稳步等本次闪避姿态不自动改变位置、消耗移动AP或保证避开地形风险。',delegation:'跨向另一个地点、越障、实际跳入沟/进入掩体、逃离接触、拉人或改变环境仍交完整KP；按真实意图判断，不因出现方向词就判换位，也不把期望不摔倒当已获得安全结果。'}}:{}),
    methodContract:{weaponUsedOnlyFor:'fight_back',unusedWeaponPlaceholder:'unarmed',builtinMeleeWeapons:['unarmed'],unarmedMeaning:'actual bodily strike, never a substitute for a declared object',otherMeleeWeapon:'must be on actor.weapons, non-firearm and not dropped; delegate an unregistered item for full Keeper classification'}};
  const mode=chase?'chase-response-v1':'combat-response-v1';
  const context=deps.store.candidateContext(turn.id),cached=context.mode===mode&&context.intent;
  const raw=cached?JSON.stringify(context.intent):await deps.call(deps.combatIntentPrompt,material,'kp.chat','transaction-combat-intent');
  deps.store.trace(turn.id,{phase:cached?'combat-intent-cache':'combat-intent',output:raw});
  let plan:TurnPlan,intent:Record<string,unknown>;
  try {
    intent=record(json(raw));
    if(intent.decision==='delegate'){if(cached)deps.store.clearCandidate(turn.id);return null;}
    exact(intent,['decision','defense','weapon','quote'],'combat intent');
    if(intent.decision!=='defend'||intent.quote!==input.text.trim()||!legalDefenses.includes(String(intent.defense)))throw Error('防御意图未逐字绑定当前合法选择');
    const defense=String(intent.defense),weapon=defense==='fight_back'?str(intent.weapon):'unarmed';
    if(defense==='fight_back'&&weapon!=='unarmed'&&!actor.weapons?.some(w=>w.name===weapon&&!w.firearm&&!w.dropped))throw Error('未持有该近战武器');
    plan=parseTurnPlan({preparations:[],rule:{tool:chase?'chase_defend':'combat_defend',args:{key:'rule',defense,weapon,...(chase?{following:actions}:{}),reason:'玩家明确应对当前已声明攻击；敌方按原获批计划继续'}},branches:{default:{proposal:{beat:{kind:state.beats.at(-1)?.kind??'consequence',tension:state.beats.at(-1)?.tension??0,reason:'保留上一主持节奏标注，仅结算已声明交锋',spotlight:[input.actorId]},operations:[],usedReceiptIds:[],continuity:'沿用本轮已批准的敌方计划'},draft:{publicText:'',privateTexts:[]},...(chase?{}:{effects})}}},state,input,deps.tools);
    for(const rng of previewRandoms()){
      const sample=executeTurnPlan(plan,state,pack,input,rng,undefined,[],[],queue.originTurnId),c=sample.state.combat;
      if(!chase&&c&&!c.pending&&c.order[c.index]?.startsWith('npc:'))throw Error('此结果还需新的NPC决策，交回完整主持');
    }
  }catch(error){deps.store.trace(turn.id,{phase:'combat-intent-delegate',error:error instanceof Error?error.message:'意图格式无效'});if(cached)deps.store.clearCandidate(turn.id);return null;}
  deps.store.saveCandidate(turn,plan,{mode,intent,promptHashes:cached?context.promptHashes??deps.promptHashes:deps.promptHashes});
  let review:ReturnType<typeof parseReview>|undefined,formatError:unknown=null;
  for(let attempt=0;attempt<2;attempt++){
    let reviewRaw:string;
    try{reviewRaw=await deps.call(deps.combatIntentReviewPrompt,{...material,candidate:intent,formatError},'kp.guardrail','transaction-combat-intent-review');}
    catch(error){throw new ReviewUnavailable(`防御意图独立复核暂不可用，已保存候选且未掷骰：${error instanceof Error?error.message:'未知错误'}`);}
    try{review=parseReview(json(reviewRaw),{publicText:'',privateTexts:[]});break;}catch(error){formatError={invalidReview:reviewRaw,error:error instanceof Error?error.message:'审查格式无效'};}
  }
  if(!review)throw new ReviewUnavailable('防御意图复核格式无效，已保存候选且未掷骰');
  deps.store.trace(turn.id,{phase:'combat-intent-review',review});
  if(!review.approved||review.issues.length){deps.store.clearCandidate(turn.id);return null;}
  return {plan,audit:{protocol:mode,review,continuationOrigin:queue.originTurnId,sourcePlanHash:createHash('sha256').update(canonical(origin!.plan)).digest('hex'),promptHashes:deps.promptHashes,candidatePromptHashes:cached?context.promptHashes:deps.promptHashes,baseStateHash:createHash('sha256').update(canonical({...state,status:'running',version:0})).digest('hex'),planHash:createHash('sha256').update(canonical(plan)).digest('hex')}};
}

/** Two model round trips in the common case; every executable branch reviewed before RNG. */
export async function runTransaction(deps:TransactionDependencies,state:KeeperState,pack:ScenarioPack,turn:KeeperTurn) {
  const {store}=deps,input=turn.input;const began=Date.now();
  if(input.kind==='world'&&(input.origin!=='host'||!needsWorldTurn(state)))throw Error('世界事务不具备当前宿主权限或失能条件');
  const baselineWorld=state.world??(pack.world?seedWorld(state,pack):undefined);
  const selectedState={...contextState(state,input.actorId),chaseActionBudget:chaseActionBudget(state,pack),...(baselineWorld?{world:worldContext(baselineWorld,[...new Set(state.players.map(p=>p.sceneId))],input.actorId)}:{})};
  const cached=store.approvedPlan(turn.id);
  const candidateContext=store.candidateContext(turn.id);
  const savedEventIds=(cached?.audit as {worldEventIds?:unknown}|undefined)?.worldEventIds??candidateContext.worldEventIds;
  let worldEvents:WorldEvent[]=savedEventIds===undefined?[]:store.worldEvents(state.id,strings(savedEventIds,'world event IDs',64));
  let candidatePromptHashes=candidateContext.promptHashes??deps.promptHashes;
  let plan:TurnPlan,audit:unknown;
  let ruleSources=store.ruleSources(state.id);
  if(cached) {plan=parseTurnPlan(cached.plan,state,input,deps.tools,true);audit=cached.audit;}
  else {
    if(store.receipts(turn.id).length)throw new Error('该回合已有旧协议回执，请按原协议恢复');
    const response=deps.reuseApprovedDefensePlans===true?await prepareCombatResponse(deps,state,{...pack,sources:[...pack.sources,...ruleSources]},turn):null;
    if(response){plan=response.plan;audit=response.audit;store.approvePlan(turn,plan,audit);}
    else {
    const total=pack.sources.reduce((n,s)=>n+s.text.length,0);
    const local=new Set(pack.scenes.filter(s=>state.players.some(p=>p.sceneId===s.id||s.exits.includes(p.sceneId))).flatMap(s=>s.refs));
    const sourceSet=total<=40_000?pack.sources:recentWithin(pack.sources.filter(s=>local.has(s.id)),24_000);
    const preloadedSources:SourceBlock[]=[];let sourceChars=0;
    for(const id of store.recentSourceReads(state.id)){
      const source=pack.sources.find(s=>s.id===id);if(!source||preloadedSources.length>=2||sourceChars+source.text.length>12_000)continue;
      preloadedSources.push(source);sourceChars+=source.text.length;
    }
    // A medium pack can still contain tens of thousands of tokens of remote
    // rooms/NPCs. Keep their directory and immutable global causes, retrieve detail.
    const scenario=contextScenario(pack,state);
    const material:unknown[]=Array.isArray(candidateContext.material)?candidateContext.material:worldEvents.length?[{worldEvents}]:[];let repairs:unknown[]=[];let reads=0,candidates=0;let accepted:TurnPlan|undefined;
    let pendingCandidate=store.candidatePlan(turn.id);
    for(let attempt=0;attempt<KEEPER_QUALITY.sourceReads+KEEPER_QUALITY.candidateAttempts&&candidates<KEEPER_QUALITY.candidateAttempts;attempt++) {
      let countedCandidate=false,readRequest=false;
      const fromCache=!!pendingCandidate;if(!fromCache)candidatePromptHashes=deps.promptHashes;
      const raw=pendingCandidate?JSON.stringify(pendingCandidate):await deps.call(deps.authorPrompt,{
        // Preparation already source-reviewed the canonical scenario. The author
        // reads raw archive blocks on demand; the independent reviewer still
        // receives the originals, rather than trusting the author's paraphrase.
        protocol:'transaction-v1',scenario,...(preloadedSources.length?{sources:preloadedSources}:{}),
        ruleTools:transactionRuleTools(deps.tools,state,input),
        // A start receipt may be followed by an NPC action in the same frozen frame.
        effectTools:input.kind==='world'&&state.combat&&state.players.some(p=>!physicallyIncapacitated(p))?{sanity:deps.tools.sanity,insanity_bout:deps.tools.insanity_bout}:input.kind==='action'&&!state.combat&&!state.chase?{combat_act:deps.tools.combat_act}:undefined,
        operationContract:deps.tools.propose,
        input,state:selectedState,
        recentMechanics:store.recentReceipts(state.id),receiptOwnership,
        audiences:audienceManifest(state,pack),
        history:recentWithin(store.history(state.id,undefined,10,true),12_000),handouts:handoutDirectory(state),ruleSources,
        material,repairs,readBudget:{remaining:Math.max(0,KEEPER_QUALITY.sourceReads-reads),maximum:KEEPER_QUALITY.sourceReads},candidateBudget:{remaining:KEEPER_QUALITY.candidateAttempts-candidates,maximum:KEEPER_QUALITY.candidateAttempts},
      },'kp.chat',repairs.length?'transaction-repair':'transaction-author');
      pendingCandidate=null;
      store.trace(turn.id,{phase:fromCache?'transaction-candidate-cache':'transaction-author',attempt,output:raw});
      try {
        const parsed=transactionObject(raw),obj=parsed.value;
        if(parsed.removedClosings)store.trace(turn.id,{phase:'transaction-json-normalized',attempt,removedClosings:parsed.removedClosings,rawHash:createHash('sha256').update(raw).digest('hex')});
        if(Object.hasOwn(obj,'read')) {
          if(reads>=KEEPER_QUALITY.sourceReads)throw new Error('只读查询预算已用完，请根据已读取资料形成候选');
          reads++;readRequest=true;exact(obj,['read']);
          const read=exact(obj.read,['sources','scenes','historyQuery','rulesQuery','world']);
          const ids=read.sources===undefined?[]:strings(read.sources,'source IDs',10),scenes=read.scenes===undefined?[]:strings(read.scenes,'scene IDs',8);
          for(const id of ids){const source=[...pack.sources,...ruleSources].find(s=>s.id===id);if(!source)throw new Error('未知来源');material.push({source});}
          if(ids.length)store.trace(turn.id,{phase:'source-read',sourceIds:ids});
          for(const id of scenes){const scene=pack.scenes.find(s=>s.id===id)??state.extraScenes?.find(s=>s.id===id);if(!scene)throw new Error('未知场景');material.push({scene,clues:pack.clues.filter(c=>c.sceneId===id),npcs:pack.npcs.filter(n=>(state.npcLocations?.[n.id]??n.sceneId)===id)});}
          if(read.historyQuery!==undefined){const query=typeof read.historyQuery==='string'?read.historyQuery.toLowerCase():str(read.historyQuery);const all=store.history(state.id,undefined,100000,true).filter(h=>h.content.toLowerCase().includes(query));material.push({history:recentWithin(all,20_000),total:all.length});}
          if(read.rulesQuery!==undefined){const sources=await deps.lookup(str(read.rulesQuery,'rules query',200));ruleSources=store.ruleSources(state.id);material.push({rules:sources,unavailable:!sources.length});}
          if(read.world!==undefined){const request=exact(read.world,['entityIds','keys','taskIds','ruleIds','linkIds','constraintIds','directory','eventIds','entityHistory','offset']);const w=state.world??seedWorld(state,pack),current=readWorldCurrent(w,request);const events=request.eventIds===undefined?[]:store.worldEvents(state.id,strings(request.eventIds,'world event IDs',16));const history=request.entityHistory===undefined?undefined:store.worldHistory(state.id,str(request.entityHistory,'entity ID',120),integer(request.offset??0,0,100000));worldEvents=[...new Map([...worldEvents,...events,...history?.events??[]].map(e=>[e.id,e])).values()];if(worldEvents.length>64)throw Error('世界事件材料超过预算');material.push({...current,worldEvents:events,worldHistory:history});}
          continue;
        }
        candidates++;countedCandidate=true;
        const candidate=parseTurnPlan(obj,state,input,deps.tools);
        // A reference to a compiled immutable entity is a legitimate indirect
        // citation. Expand its provenance; never promote runtime narration.
        const entities=[...pack.scenes,...pack.clues,...pack.npcs,...pack.truths,...pack.clocks,...pack.endings];
        const sourceIds=new Set([...pack.sources,...ruleSources].map(s=>s.id));
        for(const branch of Object.values(candidate.branches))for(const op of branch!.proposal.operations)if('refs' in op)op.refs=[...new Set(op.refs.flatMap(ref=>sourceIds.has(ref)?[ref]:entities.find(e=>e.id===ref)?.refs??[ref]))];
        // Pure previews exercise every branch and extreme numeric path with no entropy draw.
        const previews=new Map<string,unknown>();
        const randomProfiles=previewRandoms();
        for(const sampleRandom of randomProfiles) {
          const sample=executeTurnPlan(candidate,state,{...pack,sources:[...pack.sources,...ruleSources]},input,sampleRandom,undefined,ruleSources.map(s=>s.id),worldEvents);
          if(!previews.has(sample.branch))previews.set(sample.branch,{branch:sample.branch,changes:changeSet(state,sample.state,baselineWorld),audiences:audienceManifest(sample.state,pack),proposal:sample.proposal,draft:sample.draft,hostFollowup:{worldTurn:needsWorldTurn(sample.state),currentActorId:sample.state.chase?.order[sample.state.chase.index]??sample.state.combat?.order[sample.state.combat.index]??null,authority:'host queues a new world transaction atomically after commit when worldTurn=true; no extra PC declaration needed; unused NPC AP are retained'}});
        }
        // Missing branch previews (e.g. a 999 skill cannot fail a non-fumble sample) are still reviewed in candidate.
        store.saveCandidate(turn,candidate,{worldEventIds:worldEvents.map(e=>e.id),promptHashes:candidatePromptHashes,material});
        let review:ReturnType<typeof parseReview>|undefined,reviewRaw='',formatError:unknown=null;
        const reviewSources=[...new Map([...sourceSet,...preloadedSources,...material.flatMap((m:any)=>m.source?[m.source]:[])].map(source=>[source.id,source])).values()];
        for(let format=0;format<2;format++) {
          try{reviewRaw=await deps.call(deps.reviewPrompt,{scenario,sources:reviewSources,ruleSources,ruleContracts:usedRuleContracts(candidate,deps.tools),operationContract:deps.tools.propose,before:{...selectedState,players:state.players},worldMaterial:material.filter((m:any)=>m.worldEntities||m.worldEvents||m.worldHistory),recentMechanics:store.recentReceipts(state.id),receiptOwnership,input,candidate,previews:[...previews.values()],priorIssues:repairs,formatError},'kp.guardrail','transaction-review');}
          catch(error){throw new ReviewUnavailable(`独立审查暂不可用，已保存待审候选且未掷骰：${error instanceof Error?error.message:'未知故障'}`);}
          try{review=parseReview(json(reviewRaw),{publicText:'',privateTexts:[]});break;}
          catch(error){formatError={invalidReview:reviewRaw,error:error instanceof Error?error.message:'格式无效',instruction:'只修正审查JSON合同，仍须独立判断实质问题，不能因格式修正而批准'};}
        }
        if(!review)throw new ReviewUnavailable('审查格式连续无效，已保存候选且未掷骰');
        store.trace(turn.id,{phase:'transaction-review',attempt,review,output:reviewRaw});
        if(!review.approved||review.issues.length){store.clearCandidate(turn.id);repairs=[{issues:review.issues.length?review.issues:['审查未明确通过'],candidate}];continue;}
        audit={protocol:'transaction-v1',review,promptHashes:deps.promptHashes,candidatePromptHashes,worldEventIds:worldEvents.map(e=>e.id),readSourceIds:[...new Set(material.flatMap((m:any)=>m.source?[m.source.id]:[]))],preloadedSourceIds:preloadedSources.map(s=>s.id),baseStateHash:createHash('sha256').update(canonical({...state,status:'running',version:0})).digest('hex'),planHash:createHash('sha256').update(canonical(candidate)).digest('hex'),attempts:candidates,reads,approvedAt:new Date().toISOString()};
        Object.assign(audit as object,{mechanicalContext:{baseVersion:state.version,historicalReceiptIds:store.recentReceipts(state.id).map(r=>r.receipt.id)}});
        store.approvePlan(turn,candidate,audit);accepted=candidate;break;
      } catch(error) {
        if(error instanceof ReviewUnavailable)throw error;
        if(!readRequest&&!countedCandidate)candidates++;
        store.clearCandidate(turn.id);
        const current=store.state(state.id);if(!current||current.status!=='running'||current.version!==state.version)throw new Error('世界状态已改变，未执行获批事务');
        const message=error instanceof Error?error.message:'事务格式无效';repairs=[{error:message,invalidOutput:raw}];store.trace(turn.id,{phase:'transaction-invalid',attempt,error:message});
      }
    }
    if(!accepted)throw new Error(`回合事务未在预算内通过，未掷骰：${JSON.stringify(repairs).slice(0,1200)}`);
    plan=accepted;
    }
  }
  const current=store.state(state.id);if(!current||current.status!=='running'||current.version!==state.version)throw new Error('世界状态已改变，未执行获批事务');
  const hasDice=plan.rule||Object.values(plan.branches).some(b=>b?.effects?.length);
  const origin=(audit as {continuationOrigin?:string}).continuationOrigin;
  const result=executeTurnPlan(plan,state,{...pack,sources:[...pack.sources,...ruleSources]},input,deps.rng??(hasDice?store.turnRandom(turn.id):secureRandom),(key,tool,args,generate)=>store.receipt(turn.id,key,tool,args,generate),ruleSources.map(s=>s.id),worldEvents,origin);
  return {state:result.state,draft:result.draft,audit:{...(audit as object),branch:result.branch,receipts:result.receipts,durationMs:Date.now()-began,planReplayed:!!cached}};
}
