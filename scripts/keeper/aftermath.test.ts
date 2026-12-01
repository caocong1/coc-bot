import {expect,test} from 'bun:test';
import {fixture,input,proposal,ScriptAI,acknowledge} from './fixtures';
import {KeeperHarness,KEEPER_TOOLS} from '../../src/keeper/harness';
import {executeTurnPlan,parseTurnPlan} from '../../src/keeper/transaction';
import {KeeperRuntime} from '../../src/keeper/runtime';
import {worldInput,needsWorldTurn} from '../../src/keeper/aftermath';
import {CharacterStore} from '../../src/commands/sheet/CharacterStore';
import {ModeResolver} from '../../src/runtime/ModeResolver';
import {applyWorldCommand,seedWorld} from '../../src/keeper/world/kernel';
import {applyReceipt,makeRuleReceipt} from '../../src/keeper/rules';
import {injury} from '../../src/keeper/combat';
import {readRuleEvidence,type RuleEvidenceDefinition} from '../../src/keeper/rule-evidence';
import {createHash} from 'crypto';
import {existsSync,mkdirSync,mkdtempSync,rmdirSync,unlinkSync,writeFileSync} from 'fs';
import {join} from 'path';
import {tmpdir} from 'os';

const approved={approved:true,issues:[]};
function rig(){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:10,dex:40,fighting:40,dodge:20,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:1};
  f.state.players.forEach(p=>{p.hp=0;p.conditions=['重伤','濒死'];p.wound={id:`wound-${p.userId}`,atMinute:0,firstAidAttempted:false,firstAidSuccess:false,medicineSuccess:false,dyingAfterRound:1};});
  f.state.combat={round:1,roundSeconds:6,order:['npc:liang','pc:101','pc:102'],index:0,remaining:1,skip:[],pending:null};f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);return f;
}
const waitPlan=()=>({preparations:[],rule:{tool:'combat_act',args:{key:'rule',npcId:'liang',action:'wait',reason:'NPC没有继续攻击，实际轮次与伤势仍在继续'}},branches:{default:{proposal:proposal(),draft:{publicText:'',privateTexts:[]}}}});
const ai=()=>new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:waitPlan());
const runtime=(f:ReturnType<typeof rig>,model:ScriptAI,rng:()=>number)=>new KeeperRuntime({db:f.db,aiClient:model,aiConfig:{chatModel:'author',guardrailModel:'review'} as any,store:new CharacterStore(f.db),modeResolver:new ModeResolver(),harness:{protocol:'transaction',rng}});

test('host aftermath survives commit/replay, advances real rounds and ends only after real dying failures',async()=>{
  const f=rig(),model=ai();let draws=0;const rng=()=>++draws<=2?1:100,h=new KeeperHarness(model,f.store,{model:'author',reviewModel:'review',protocol:'transaction',rng});
  try{const t=f.store.newTurn(f.state,worldInput(f.state));const r=await h.run(f.state,f.pack,t);expect(draws).toBe(2);expect(r.state.players.every(p=>!p.conditions.includes('死亡'))).toBe(true);expect(r.state.elapsedMinutes).toBe(.1);expect(r.state.actorVersions).toBeUndefined();
    const again=await h.run(f.state,f.pack,t);expect(draws).toBe(2);expect(model.calls).toHaveLength(2);expect(again.state).toEqual(r.state);f.store.commit(t,r.state,r.draft,r.audit);expect(f.store.queued(f.state.id)).toHaveLength(1);expect(f.store.queued(f.state.id)[0].input.origin).toBe('host');
    const rt=runtime(f,model,rng);const previous=await rt.retry(f.state.groupId,101);acknowledge(previous);expect(model.calls).toHaveLength(2);const out=await rt.retry(f.state.groupId,101);acknowledge(out);const done=f.store.state(f.state.id)!;expect(done.players.every(p=>p.conditions.includes('死亡'))).toBe(true);expect(done.endReason).toBe('all-investigators-lost');expect(done.elapsedMinutes).toBe(.2);expect(f.store.queued(done.id)).toHaveLength(0);expect(out.text).toContain('死亡');expect(f.store.history(done.id,101).filter(h=>h.role==='user')).toHaveLength(0);
  }finally{f.db.close();}
});

test('automatic delivery follows a bounded batch and preserves the unresolved world queue without forcing death',async()=>{
  const f=rig(),model=ai(),rt=runtime(f,model,()=>1);f.store.newTurn(f.state,worldInput(f.state),true);let delivered=0;rt.setDelivery(async(_group,out)=>{delivered++;acknowledge(out);});
  try{const out=await rt.retry(f.state.groupId,101);const s=f.store.state(f.state.id)!;expect(delivered).toBe(8);expect(model.calls).toHaveLength(16);expect(s.status).toBe('running');expect(s.players.every(p=>!p.conditions.includes('死亡'))).toBe(true);expect(s.medicalRound).toBe(8);expect(f.store.queued(s.id)).toHaveLength(1);expect(out.text).toContain('本批世界后续已保存');}finally{f.db.close();}
});

test('players cannot forge world input; NPC combat can continue for a conscious or split party but must stop for a PC or pending defense',async()=>{
  const f=rig(),model=ai(),rt=runtime(f,model,()=>1);try{const out=await rt.input(f.state.groupId,101,'替大家行动','world');expect(out.text).toContain('不能作为玩家行动');expect(model.calls).toHaveLength(0);expect(f.store.queued(f.state.id)).toHaveLength(0);f.state.players[1].hp=1;f.state.players[1].conditions=[];expect(needsWorldTurn(f.state)).toBe(true);f.state.players[1].hp=0;f.state.players[1].conditions=['濒死'];f.state.players[1].sceneId='archive';expect(needsWorldTurn(f.state)).toBe(true);f.state.combat!.index=1;expect(needsWorldTurn(f.state)).toBe(false);f.state.combat!.index=0;f.state.combat!.pending={attackerId:'npc:liang',targetUserId:101,bonus:0,declaredInTurn:'previous'};expect(needsWorldTurn(f.state)).toBe(false);}finally{f.db.close();}
});

function splitRig(split=true,pcTurn=false){const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:10,dex:40,fighting:40,dodge:20,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:1};if(split)f.state.players[1].sceneId='archive';f.state.combat={round:1,roundSeconds:6,order:['npc:liang','pc:101','pc:102'],index:pcTurn?2:0,remaining:1,skip:[],pending:null};f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);return f;}

test('a conscious solo withdrawal atomically queues the next NPC even after it splits the party',async()=>{
 const f=splitRig(false,true);try{const i=input('pc-leaves','我走进档案室。','action',102),t=f.store.newTurn(f.state,i),model=new ScriptAI((s,p)=>s.includes('独立 CoC 回合事务')?approved:{preparations:[],rule:{tool:'combat_act',args:{key:'rule',action:'move',sceneId:'archive',ref:p.ruleSources.find((s:any)=>s.document.includes('脱离近身战斗')).id,reason:'本人用整次行动离开门厅'}},branches:{default:{proposal:proposal(),draft:{publicText:'',privateTexts:[]}}}});
 const r=await new KeeperHarness(model,f.store,{model:'a',reviewModel:'r',protocol:'transaction',rng:()=>{throw Error('no dice');}}).run(f.state,f.pack,t);f.store.commit(t,r.state,r.draft,r.audit);
 const q=f.store.queued(f.state.id);expect(q).toHaveLength(1);expect(q[0].input.kind).toBe('world');expect(q[0].input.origin).toBe('host');expect(r.state.players.map(p=>p.sceneId)).toEqual(['hall','archive']);expect(r.state.players.every(p=>p.hp>0&&!p.conditions.length)).toBe(true);expect(r.state.combat!.order[r.state.combat!.index]).toBe('npc:liang');
 }finally{f.db.close();}
});

const encounterPlan=()=>({preparations:[],rule:null,branches:{default:{proposal:proposal([{type:'observe',sceneId:'archive',audience:[102],text:'你在档案室第一次看清有来源的恐怖形态。',refs:['radio-hall'],reason:'实际读者自己的局部目击'}]),draft:{publicText:'',privateTexts:[{userId:102,fromObservation:0}]},effects:[{tool:'sanity',args:{key:'effect-0',successLoss:'0',failureLoss:'6',ref:'radio-hall',exposure:'archive-first-look',reason:'测试一次实际目击，叙事语义另须独立审查'},targetId:102,when:'always'},{tool:'insanity_bout',args:{key:'effect-1',reason:'仅在真实SAN触发时处理'},targetId:102,when:'insanity_pending'}]}}});
test('first perception can resolve SAN for a real split observer before any attack, without spending NPC allowance or giving the archive actor knowledge',async()=>{
 const f=splitRig();try{let draws=0;const values=[100,1,6,2,1],model=new ScriptAI((s,p)=>{if(s.includes('独立 CoC 回合事务'))return approved;expect(p.effectTools.sanity).toBe(KEEPER_TOOLS.sanity);expect(p.effectTools.insanity_bout).toBe(KEEPER_TOOLS.insanity_bout);return encounterPlan();}),i=worldInput(f.state),t=f.store.newTurn(f.state,i);
 const h=new KeeperHarness(model,f.store,{model:'a',reviewModel:'r',protocol:'transaction',rng:()=>values[draws++]!}),r=await h.run(f.state,f.pack,t);
 expect(draws).toBe(5);expect(r.state.players[1].san).toBe(54);expect(r.state.players[1].conditions).toContain('疯狂昏厥');expect(r.state.players[0]).toEqual(f.state.players[0]);expect(r.state.combat).toEqual(f.state.combat);expect(r.state.elapsedMinutes).toBe(0);expect(r.state.sanityExposures).toEqual(['102:archive-first-look']);expect(r.draft.privateTexts.map(p=>p.userId)).toEqual([102]);expect(r.draft.publicText).toBe('');
 const again=await h.run(f.state,f.pack,t);expect(draws).toBe(5);expect(again.state).toEqual(r.state);f.store.commit(t,r.state,r.draft,r.audit);expect(f.store.queued(f.state.id)).toHaveLength(1);
 const already=structuredClone(f.state);already.sanityExposures=[...r.state.sanityExposures];const plan=parseTurnPlan(encounterPlan(),already,worldInput(already),KEEPER_TOOLS);expect(()=>executeTurnPlan(plan,already,f.pack,worldInput(already),()=>{throw Error('a duplicate exposure must not roll');})).toThrow('同一恐怖事件');
 }finally{f.db.close();}
});
test('perception-only world transactions cannot grant free actions, fake observations, raw harm or a skipped empty effect',()=>{
 for(const mode of ['empty','npc','harm','unobserved','skipped']){const f=splitRig();try{const p:any=encounterPlan(),b=p.branches.default;if(mode==='empty')b.effects=[];if(mode==='npc')b.proposal.operations.push({type:'npc',npcId:'liang',note:'免费推进NPC',reason:'不能混入无主行动'});if(mode==='harm'){b.effects=[{tool:'harm',args:{formula:'1',ref:'radio-hall',reason:'凭空扣血'},targetId:102}];}if(mode==='unobserved')b.effects[0].targetId=101;if(mode==='skipped')b.effects=[b.effects[1]];
 const run=()=>{const plan=parseTurnPlan(p,f.state,worldInput(f.state),KEEPER_TOOLS);executeTurnPlan(plan,f.state,f.pack,worldInput(f.state),()=>{throw Error('no new die');});};expect(run).toThrow();expect(f.state.version).toBe(0);
 }finally{f.db.close();}}
});
test('SAN cannot follow an unresolved attack declaration and strand an incapacitated PC at its own defense',()=>{
 const f=splitRig();try{const p:any=encounterPlan();p.rule={tool:'combat_act',args:{key:'rule',action:'attack',npcId:'liang',targetId:'pc:101',reason:'当次声明攻击'}};p.branches.default.proposal.operations=[{type:'observe',sceneId:'hall',audience:[101],text:'你看到来袭的恐怖存在。',refs:['radio-hall'],reason:'现场观察'}];p.branches.default.draft.privateTexts=[{userId:101,fromObservation:0}];p.branches.default.effects.forEach((e:any)=>e.targetId=101);const plan=parseTurnPlan(p,f.state,worldInput(f.state),KEEPER_TOOLS);let draws=0;expect(()=>executeTurnPlan(plan,f.state,f.pack,worldInput(f.state),()=>{draws++;return 100;})).toThrow('理智与发作须先于攻击声明');expect(draws).toBe(0);expect(f.state.combat!.pending).toBeNull();
 }finally{f.db.close();}
});
test('split conscious NPC turn: real attack declaration reaches only the actual target and still waits for its own defense',async()=>{
 const f=splitRig();try{const i=worldInput(f.state),t=f.store.newTurn(f.state,i),model=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:{preparations:[],rule:{tool:'combat_act',args:{key:'rule',npcId:'liang',action:'attack',targetId:'pc:101',bonus:0,reason:'NPC当次行动攻击同场调查员'}},branches:{default:{proposal:proposal([{type:'observe',sceneId:'hall',audience:[101],text:'老梁抬手向你攻来。',refs:['radio-hall'],reason:'本人在现场看见来势'}]),draft:{publicText:'',privateTexts:[{userId:101,fromObservation:0}]}}}});
 const r=await new KeeperHarness(model,f.store,{model:'author',reviewModel:'review',protocol:'transaction',rng:()=>{throw Error('declaration is not a die');}}).run(f.state,f.pack,t);
 expect(r.state.combat!.pending!.targetUserId).toBe(101);expect(r.draft.publicText).toBe('');expect(r.draft.privateTexts.map(p=>p.userId)).toEqual([101]);expect(r.state.facts.every(f=>f.audience!=='all'&&!f.audience.includes(102))).toBe(true);expect(r.state.players[1].sceneId).toBe('archive');f.store.commit(t,r.state,r.draft,r.audit);expect(f.store.queued(f.state.id)).toHaveLength(0);expect(f.store.history(f.state.id,101).filter(h=>h.role==='user')).toHaveLength(0);
 }finally{f.db.close();}
});
test('split conscious NPC turn: unscoped public prose, unobserved private prose, unconscious witnesses and PC control are refused before dice',async()=>{
 for(const mode of ['public','unobserved','unconscious','pc-move']){const f=splitRig();try{if(mode==='unconscious'){f.state.players[1].hp=0;f.state.players[1].conditions=['昏迷'];}const p:any={preparations:[],rule:{tool:'combat_act',args:{key:'rule',action:'wait',reason:'NPC有动机暂不出手，消耗实际行动'}},branches:{default:{proposal:proposal(),draft:{publicText:'',privateTexts:[]}}}};
 if(mode==='public')p.branches.default.draft.publicText='远处的人也看见NPC。';if(mode==='unobserved')p.branches.default.draft.privateTexts=[{userId:102,text:'隔墙看见NPC行动。'}];if(mode==='unconscious')p.branches.default.proposal.operations=[{type:'observe',sceneId:'archive',audience:[102],text:'你看见新的事实。',refs:[],reason:'错误赋予失能者知觉'}];if(mode==='pc-move')p.branches.default.proposal.operations=[{type:'move',users:[101],sceneId:'archive',reason:'擅自代玩家撤离'}];
 const model=new ScriptAI(()=>p);await expect(new KeeperHarness(model,f.store,{model:'a',reviewModel:'r',protocol:'transaction',rng:()=>{throw Error('no dice');}}).run(f.state,f.pack,f.store.newTurn(f.state,worldInput(f.state)))).rejects.toThrow('未掷骰');expect(f.store.state(f.state.id)!.version).toBe(0);
 }finally{f.db.close();}}
});
test('split conscious NPC turn: its movement uses the registered source and gives each observer only the actual local event',async()=>{
 const f=splitRig();try{const t=f.store.newTurn(f.state,worldInput(f.state)),model=new ScriptAI((s,p)=>{if(s.includes('独立 CoC 回合事务'))return approved;const source=p.ruleSources.find((s:any)=>s.document.includes('脱离近身战斗'));return{preparations:[],rule:{tool:'combat_act',args:{key:'rule',npcId:'liang',action:'move',sceneId:'archive',ref:source.id,reason:'NPC实际用行动走过相邻门口'}},branches:{default:{proposal:proposal([{type:'observe',sceneId:'archive',audience:[102],text:'老梁从门口走入档案室。',refs:[],reason:'你在这里看见到达'},{type:'observe',sceneId:'hall',audience:[101],text:'老梁从门厅向档案室离去。',refs:[],reason:'你在这里看见离去'}]),draft:{publicText:'',privateTexts:[{userId:102,fromObservation:0},{userId:101,fromObservation:1}]}}}};});
 const r=await new KeeperHarness(model,f.store,{model:'a',reviewModel:'r',protocol:'transaction',rng:()=>{throw Error('no die for walking');}}).run(f.state,f.pack,t);expect(r.state.npcLocations?.liang).toBe('archive');expect(r.state.combat!.order[r.state.combat!.index]).toBe('pc:101');expect(r.state.players).toEqual(f.state.players);expect(r.draft.publicText).toBe('');expect(r.draft.privateTexts.find(p=>p.userId===101)!.text).not.toContain('走入档案室');
 }finally{f.db.close();}
});

test('aftermath cannot fabricate PC recovery, movement, perceptions or a chosen ending before dice',async()=>{
  for(const change of ['draft','move']){const f=rig(),p=waitPlan();if(change==='draft')p.branches.default.draft.publicText='你们醒来了。';else (p.branches.default.proposal.operations as any[]).push({type:'move',users:[101],sceneId:'archive',reason:'擅自撤离'});const model=new ScriptAI(()=>p),h=new KeeperHarness(model,f.store,{model:'a',reviewModel:'r',protocol:'transaction',rng:()=>{throw Error('must not draw');}});
    try{await expect(h.run(f.state,f.pack,f.store.newTurn(f.state,worldInput(f.state)))).rejects.toThrow('未掷骰');expect(f.store.receipts(worldInput(f.state).id)).toHaveLength(0);}finally{f.db.close();}}
});

test('an incapacitated investigator cannot inspect or learn a new world event merely by being present',()=>{
  const f=rig(),w=seedWorld(f.state,f.pack),refs=new Set(f.pack.sources.map(s=>s.id)),i=input('world-awareness');try{
    expect(()=>applyWorldCommand(w,{kind:'inspect',entityId:'npc:liang',keys:[],observers:['pc:101'],refs:[],reason:'无意识者不可能主动观察'},f.state,f.pack,i,refs)).toThrow('失能者');
    applyWorldCommand(w,{kind:'inspect',entityId:'pc:101',keys:[],observers:['npc:liang'],refs:[],reason:'同场NPC查看'},f.state,f.pack,i,refs);const event=w.lastEvents.at(-1)!;
    expect(()=>applyWorldCommand(w,{kind:'notice',speakerId:'npc:liang',eventId:event.id,listeners:['pc:101'],mode:'told',refs:[],reason:'说给昏迷者不会令其知情'},f.state,f.pack,i,refs)).toThrow('失能者');expect(w.knowledge['pc:101']??[]).toHaveLength(0);
  }finally{f.db.close();}
});

test('fainting expiry returns the actual higher-DEX initiative instead of granting another NPC turn',()=>{
  const f=rig();try{
    f.state.players.forEach(p=>{p.hp=5;p.conditions=['疯狂昏厥','疯狂发作：昏厥','临时疯狂基础期'];delete p.wound;p.insanity={bout:6,remainingRounds:1,temporaryUntil:60};});
    f.state.combat!.order=['pc:101','npc:liang','pc:102'];f.state.combat!.index=1;
    const receipt=makeRuleReceipt('combat_act',{key:'rule',action:'wait',reason:'等待当前轮次结束'},f.state,worldInput(f.state),f.pack,()=>{throw Error('no injury roll');});applyReceipt(f.state,receipt);
    expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:101');expect(f.state.medicalRound).toBe(1);expect(f.state.players.every(p=>!p.conditions.includes('疯狂昏厥'))).toBe(true);expect(f.state.players[0].conditions).toContain('临时疯狂基础期');expect(needsWorldTurn(f.state)).toBe(false);
  }finally{f.db.close();}
});

test('zero-HP execution spends a real attack profile and cannot repeat its per-round allowance',()=>{
  const f=rig();try{
    f.pack.npcs[0].combat!.attacks=2;f.pack.npcs[0].combat!.profiles=[{id:'claw',name:'爪击',skill:40,damage:'1',damageBonus:'0',impale:false,perRound:1},{id:'bite',name:'啃咬',skill:40,damage:'1',damageBonus:'0',impale:false,perRound:1}];f.state.combat!.remaining=2;
    const call=(targetId:string,attackId:string)=>makeRuleReceipt('combat_act',{key:attackId,action:'execute',npcId:'liang',targetId,attackId,method:'近距离对无法反抗者施加致命伤',ref:f.pack.sources[0].id,reason:'已固定的敌对行为及零HP规则'},f.state,worldInput(f.state),f.pack,()=>{throw Error('direct execution draws no dice');});
    applyReceipt(f.state,call('pc:101','claw'));expect(f.state.players[0].conditions).toContain('死亡');expect(f.state.players[1].conditions).not.toContain('死亡');expect(f.state.combat?.remaining).toBe(1);expect(()=>call('pc:102','claw')).toThrow('已用完');
    applyReceipt(f.state,call('pc:102','bite'));expect(f.state.players[1].conditions).toContain('死亡');expect(f.state.combat).toBeNull();
  }finally{f.db.close();}
});

test('direct execution cannot bypass positive HP, armor, distance, source authority or firearm resources',()=>{
  for(const invalid of ['positive-hp','armor','distance','source','held','ammo','jammed']){const f=rig();try{
    const args={key:'rule',action:'execute',npcId:'liang',targetId:'pc:101',method:'明确的近距离致死动作',ref:f.pack.sources[0].id,reason:'验证不能绕过现场条件'};
    if(invalid==='positive-hp')f.state.players[0].hp=1;if(invalid==='armor')f.state.players[0].armor=1;if(invalid==='distance')f.state.npcLocations={liang:'archive'};if(invalid==='source')args.ref='missing';if(invalid==='held')f.state.combat!.holds=[{holderId:'pc:102',targetId:'npc:liang'}];
    if(invalid==='ammo'||invalid==='jammed'){Object.assign(f.pack.npcs[0].combat!,{firearm:true,ammo:invalid==='ammo'?0:2});if(invalid==='jammed')f.state.npcJammed=['liang'];}
    expect(()=>makeRuleReceipt('combat_act',args,f.state,worldInput(f.state),f.pack,()=>{throw Error('must reject before dice');})).toThrow();expect(f.state.players.every(p=>!p.conditions.includes('死亡'))).toBe(true);
  }finally{f.db.close();}}
  const f=rig();try{Object.assign(f.pack.npcs[0].combat!,{firearm:true,ammo:2,attacks:2});f.state.combat!.remaining=2;const r=makeRuleReceipt('combat_act',{key:'rule',action:'execute',npcId:'liang',targetId:'pc:101',method:'枪口抵近后扣动扳机',ref:f.pack.sources[0].id,reason:'真实消耗一发弹药'},f.state,worldInput(f.state),f.pack,()=>{throw Error('no dice');});applyReceipt(f.state,r);expect(f.state.npcAmmo?.liang).toBe(1);expect(f.state.combat?.remaining).toBe(1);}finally{f.db.close();}
});

test('ordinary damage at zero HP is not fabricated death; damage display retains the actual hit',()=>{
  const f=rig();try{const p=f.state.players[0],noDraw=()=>{throw Error('no consciousness roll at zero HP');};expect(injury(p,3,noDraw)).toEqual({userId:p.userId,hpLoss:0,damage:3,conditions:[]});p.hp=1;p.conditions=[];const hit=injury(p,6,()=>1);expect(hit.hpLoss).toBe(1);expect(hit.damage).toBe(6);expect(hit.conditions).toContain('濒死');}finally{f.db.close();}
});

test('an attached bite cannot borrow an unused claw profile to bypass its execution allowance',()=>{
  const f=rig();try{f.pack.npcs[0].combat!.attacks=2;f.pack.npcs[0].combat!.profiles=[{id:'claw',name:'爪',skill:40,damage:'1',damageBonus:'0',impale:false,perRound:1},{id:'bite',name:'咬',skill:40,damage:'1',damageBonus:'0',impale:false,perRound:1,attachment:{strength:40,damage:'1'}}];f.state.combat!.remaining=2;f.state.bites=[{npcId:'liang',targetUserId:101,strength:40,damage:'1',attachedRound:0}];const args={key:'rule',action:'execute',npcId:'liang',targetId:'pc:101',method:'继续以啃咬处置零HP目标',ref:f.pack.sources[0].id,reason:'不能把咬住期间禁用的爪算作另一免费处置'};
    expect(()=>makeRuleReceipt('combat_act',{...args,attackId:'claw'},f.state,worldInput(f.state),f.pack,()=>{throw Error('no dice');})).toThrow('咬住期间');const r=makeRuleReceipt('combat_act',{...args,attackId:'bite'},f.state,worldInput(f.state),f.pack,()=>{throw Error('no dice');});applyReceipt(f.state,r);expect(f.state.players[0].conditions).toContain('死亡');expect(f.state.combat!.attacksUsed?.['npc:liang']?.bite).toBe(1);
  }finally{f.db.close();}
});

test('disarming an NPC also prevents its old weapon damage against an unconscious target',()=>{
  const f=rig();try{f.pack.npcs[0].combat!.damage='20';f.state.npcDisarmed=['liang'];f.state.players[0].hp=5;f.state.players[0].conditions=['昏迷'];const r=makeRuleReceipt('combat_act',{key:'rule',action:'finish',npcId:'liang',targetId:'pc:101',reason:'被缴械后只能按实际徒手攻击，不再使用掉落武器'},f.state,worldInput(f.state),f.pack,(_min,max)=>max===100?20:max);applyReceipt(f.state,r);expect(f.state.players[0].hp).toBe(2);expect(f.state.players[0].conditions).not.toContain('死亡');expect(r.result.playerEffects?.[0].damage).toBe(3);}finally{f.db.close();}
});

test('critical rule evidence preserves the verified original and rejects changed or escaped files',()=>{
  const root=mkdtempSync(join(tmpdir(),'keeper-rule-evidence-')),raw=join(root,'raw'),file=join(raw,'book.txt'),outside=join(root,'outside.txt');mkdirSync(raw);
  const text='前文\nSECTION START\n原件的规则段落。\nSECTION END\n后文',def:RuleEvidenceDefinition={id:'rule-test',rawFile:'book.txt',sha256:createHash('sha256').update(text).digest('hex'),start:'SECTION START',end:'SECTION END',document:'导入的测试规则原件'};writeFileSync(file,text);writeFileSync(outside,text);
  try{expect(readRuleEvidence(def,root)).toEqual({id:def.id,document:def.document,text:'SECTION START\n原件的规则段落。'});expect(readRuleEvidence({...def,rawFile:'missing.txt'},root)).toBeNull();expect(()=>readRuleEvidence({...def,rawFile:'../outside.txt'},root)).toThrow('路径越界');writeFileSync(file,text+'改动');expect(()=>readRuleEvidence(def,root)).toThrow('哈希变化');}
  finally{for(const path of [file,outside])if(existsSync(path))unlinkSync(path);rmdirSync(raw);rmdirSync(root);}
});
