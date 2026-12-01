import { expect,test } from 'bun:test';
import { fixture,input,proposal,ScriptAI } from './fixtures';
import { applyReceipt,makeRuleReceipt,type Random } from '../../src/keeper/rules';
import { KeeperHarness,KEEPER_TOOLS } from '../../src/keeper/harness';
import {parseTurnPlan} from '../../src/keeper/transaction';
import {readRuleEvidence,ESCAPE_COMBAT_EVIDENCE} from '../../src/keeper/rule-evidence';
import {reduceTurn} from '../../src/keeper/reducer';
import {seedWorld} from '../../src/keeper/world/kernel';
import {receiptPresentation} from '../../src/keeper/presentation';

function rig(){const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].attributes={str:85};f.pack.npcs[0].combat={hp:20,dex:80,fighting:30,dodge:30,armor:0,damage:'1d6',damageBonus:'1d4',impale:false,attacks:2};f.state.combat={round:1,order:['npc:liang','pc:101','pc:102'],index:0,remaining:2,skip:[],pending:null};const call=(tool:string,args:Record<string,unknown>,id='act',actorId=101,rng:Random=()=>10)=>makeRuleReceipt(tool,{key:id,reason:'实际推门与玩家选择',...args},f.state,input(id,'实际动作','action',actorId),f.pack,rng);return Object.assign(f,{call});}

const move={action:'move',sceneId:'archive',ref:ESCAPE_COMBAT_EVIDENCE.id};
function moving(){const f=rig(),source=readRuleEvidence(ESCAPE_COMBAT_EVIDENCE);expect(source).not.toBeNull();f.pack.sources.push(source!);f.state.combat!.index=1;f.state.combat!.remaining=1;return f;}
test('combat movement: source-grounded solo withdrawal spends the action and retains everyone else, injuries and initiative',()=>{
 const f=moving();try{f.state.players[0].hp=2;const before=structuredClone(f.state),r=f.call('combat_act',move,'leave',101,()=>{throw Error('ordinary withdrawal is not a die');});applyReceipt(f.state,r);
 expect(f.state.players[0].sceneId).toBe('archive');expect(f.state.players[0].hp).toBe(2);expect(f.state.players[1]).toEqual(before.players[1]);expect(f.state.combat?.order).toEqual(before.combat!.order);expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:102');expect(f.state.elapsedMinutes).toBe(0);expect(f.state.combat?.round).toBe(1);
 }finally{f.db.close();}
});
test('combat movement: NPC pursuit spends its whole turn; the old room cannot be attacked through the wall',()=>{
 const f=moving();try{f.state.combat!.index=0;f.state.combat!.remaining=2;const r=f.call('combat_act',move,'follow',101,()=>{throw Error('no die');});applyReceipt(f.state,r);expect(f.state.npcLocations?.liang).toBe('archive');expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:101');expect(receiptPresentation(r,f.state).text).toBe('');
 f.state.combat!.index=0;f.state.combat!.remaining=2;expect(()=>f.call('combat_act',{action:'attack',targetId:'pc:101',bonus:0},'through-wall',101,()=>{throw Error('no entropy before contact');})).toThrow('实际同场');
 f.state.combat!.index=1;f.state.combat!.remaining=1;expect(()=>f.call('combat_act',{action:'attack',targetId:'npc:liang',weapon:'unarmed',defense:'dodge',bonus:0},'pc-through-wall',101,()=>{throw Error('no entropy');})).toThrow('实际同场');
 }finally{f.db.close();}
});
test('combat movement: world operations cannot move a combatant for free, and a stale melee declaration cannot hit across rooms',()=>{
 const f=moving();try{f.state.combat!.index=0;f.state.combat!.remaining=2;
 expect(()=>parseTurnPlan({preparations:[],rule:{tool:'combat_act',args:{key:'rule',action:'wait',reason:'停止攻击'}},branches:{default:{proposal:proposal([{type:'npc_move',npcId:'liang',sceneId:'archive',reason:'不允许附赠追近'}]),draft:{publicText:'',privateTexts:[]}}}},f.state,input(),KEEPER_TOOLS)).toThrow('支付本人行动');
 applyReceipt(f.state,f.call('combat_act',{action:'attack',targetId:'pc:101',bonus:0},'declared'));f.state.npcLocations={liang:'archive'};let draws=0;
 expect(()=>f.call('combat_defend',{defense:'dodge'},'reply',101,()=>{draws++;return 20;})).toThrow('实际同场');expect(draws).toBe(0);
 }finally{f.db.close();}
});
test('combat movement: restraint, pending defense, wrong actor, missing source and disconnected places reject without a new die or mutation',()=>{
 for(const mode of ['bite','hold','pending','actor','source','altered','path','dead']){const f=moving();try{
 if(mode==='bite')f.state.bites=[{npcId:'liang',targetUserId:101,strength:90,damage:'1d3',attachedRound:1}];
 if(mode==='hold')f.state.combat!.holds=[{holderId:'npc:liang',targetId:'pc:101'}];
 if(mode==='pending')f.state.combat!.pending={attackerId:'npc:liang',targetUserId:101,bonus:0,declaredInTurn:'previous'};
 if(mode==='source')f.pack.sources=f.pack.sources.filter(s=>s.id!==ESCAPE_COMBAT_EVIDENCE.id);
 if(mode==='altered')f.pack.sources.find(s=>s.id===ESCAPE_COMBAT_EVIDENCE.id)!.text+=' 改动过的文本不能沿用原文身份。';
 if(mode==='dead')f.state.players[0].conditions=['死亡'];
 const before=structuredClone(f.state);let draws=0;expect(()=>f.call('combat_act',{...move,...(mode==='path'?{sceneId:'unconnected'}:{})},'invalid',mode==='actor'?102:101,()=>{draws++;return 1;})).toThrow();expect(draws).toBe(0);expect(f.state).toEqual(before);
 }finally{f.db.close();}}
});
test('combat movement: world path conditions and occupied body plans still veto relocation atomically',()=>{
 for(const mode of ['closed','occupied']){const f=moving();try{f.state.world=seedWorld(f.state,f.pack);const w=f.state.world;
 if(mode==='closed'){w.entities['world-door']={id:'world-door',kind:'object',name:'门',locationId:'place:hall',props:{open:false},refs:[],origin:'runtime'};for(const l of Object.values(w.links))if(l.fromId==='place:hall'&&l.toId==='place:archive')l.conditions=[{entityId:'world-door',key:'open',equals:true}];}
 else w.tasks['test-plan']={id:'test-plan',actorId:'pc:101',startSecond:0,dueSecond:60,conditions:[],effects:[],basis:[],refs:[],reason:'尚未取消的身体活动',status:'pending'};
 const before=structuredClone(f.state),r=f.call('combat_act',move,'world-move',101,()=>{throw Error('no dice');});expect(()=>reduceTurn(f.state,f.pack,input('world-move'),proposal([],[r.id]),[r])).toThrow(mode==='closed'?'通路已阻断':'占用身体');expect(f.state).toEqual(before);
 }finally{f.db.close();}}
});
test('combat movement: the full transaction records one actual move, audience split and durable replay without free extra movement',async()=>{
 const f=moving();try{f.pack.sources=f.pack.sources.filter(s=>s.id!==ESCAPE_COMBAT_EVIDENCE.id);f.state.world=seedWorld(f.state,f.pack);f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);const t=f.store.newTurn(f.state,input('move-full','我独自退到档案室。'));
 const ai=new ScriptAI((s,p)=>{if(s.includes('独立 CoC 回合事务'))return{approved:true,issues:[]};const source=p.ruleSources.find((s:any)=>s.document===ESCAPE_COMBAT_EVIDENCE.document);expect(source.id).not.toBe(ESCAPE_COMBAT_EVIDENCE.id);return{preparations:[],rule:{tool:'combat_act',args:{key:'rule',...move,ref:source.id,reason:'本人当前行动，真实退入相邻房间'}},branches:{default:{proposal:proposal([{type:'observe',text:'你退入档案室。',sceneId:'archive',audience:[101],refs:[],reason:'本人实际到达'}]),draft:{publicText:'',privateTexts:[{userId:101,text:'你退入档案室。'}]}}}};});
 const h=new KeeperHarness(ai,f.store,{model:'author',reviewModel:'review',protocol:'transaction',rng:()=>{throw Error('no die');}}),r=await h.run(f.state,f.pack,t);
 expect(r.state.players[0].sceneId).toBe('archive');expect(r.state.world!.entities['pc:101'].locationId).toBe('place:archive');expect(r.state.players[1].sceneId).toBe('hall');expect(r.draft.publicText).toBe('');expect(r.draft.privateTexts.every(p=>p.userId===101)).toBe(true);expect(ai.calls).toHaveLength(2);
 const receipts=f.store.receipts(t.id),replay=await h.run(f.state,f.pack,t);expect(replay.state).toEqual(r.state);expect(ai.calls).toHaveLength(2);expect(receipts.filter(r=>r.tool==='combat_act')).toHaveLength(1);expect(f.store.receipts(t.id)).toEqual(receipts);
 }finally{f.db.close();}
});

test('an NPC door challenge waits for the targeted player and consumes its full physical action',()=>{
  const f=rig();try{let draws=0;const ask=f.call('combat_act',{action:'challenge',targetId:'pc:102',skill:'STR',opponentSkill:'STR',purpose:'推开被抵住的门'},'declare',101,()=>{draws++;return 1;});applyReceipt(f.state,ask);expect(draws).toBe(0);expect(f.state.combat?.pending?.challenge?.difficulty).toBe('hard');expect(f.state.combat?.remaining).toBe(1);
    expect(()=>f.call('combat_defend',{defense:'resist'},'wrong',101)).toThrow('没有等待');expect(()=>f.call('combat_defend',{defense:'resist'},'declare',102)).toThrow('后续输入');
    const defend=f.call('combat_defend',{defense:'resist'},'reply',102,()=>10);applyReceipt(f.state,defend);expect(defend.result.passed).toBe(true);expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:101');expect(f.state.offers).toEqual({});expect(f.state.players[1].hp).toBe(f.state.players[1].hpMax);expect(defend.result.text).not.toContain('85');
  }finally{f.db.close();}
});

test('an ordinary combat action cannot bypass initiative, invent NPC attributes or buy a free retry',()=>{
  const f=rig();try{const task={skill:'STR',opponentId:'npc:liang',opponentSkill:'STR',bonus:0,purpose:'与门外的人争夺通路'};expect(()=>f.call('combat_task',task)).toThrow('本人当前行动');f.state.combat!.index=1;f.state.combat!.remaining=1;
    const check=f.call('combat_task',task,'try',101,()=>80);applyReceipt(f.state,check);expect(check.result.passed).toBe(false);expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:102');expect(f.state.offers).toEqual({});expect(()=>f.call('combat_task',task,'again')).toThrow('本人当前行动');
    f.state.combat!.index=1;delete f.pack.npcs[0].attributes;expect(()=>f.call('combat_task',task)).toThrow('来源明确');
  }finally{f.db.close();}
});

test('voluntarily yielding a challenge is a real failure outcome with no dice or hidden injury',()=>{
  const f=rig();try{applyReceipt(f.state,f.call('combat_act',{action:'challenge',targetId:'pc:101',skill:'STR',purpose:'推门'},'declare'));let draws=0;const r=f.call('combat_defend',{defense:'yield'},'yield',101,()=>{draws++;return 1;});applyReceipt(f.state,r);expect(r.result.passed).toBe(false);expect(draws).toBe(0);expect(f.state.combat?.pending).toBeNull();expect(f.state.players[0].hp).toBe(f.state.players[0].hpMax);}finally{f.db.close();}
});

test('a previously committed unversioned challenge retains its promised residual NPC action',()=>{
  const f=rig();try{applyReceipt(f.state,f.call('combat_act',{action:'challenge',targetId:'pc:101',skill:'STR',purpose:'推门'},'declare'));delete f.state.combat!.pending!.challenge!.cost;const r=f.call('combat_defend',{defense:'resist'},'reply');applyReceipt(f.state,r);expect(f.state.combat?.index).toBe(0);expect(f.state.combat?.remaining).toBe(1);expect(f.state.combat?.pending).toBeNull();}finally{f.db.close();}
});

test('combat: pending defense does not tick time, completing the real round does, legacy rounds retain their timing',()=>{
  const f=rig();try{f.state.combat!.roundSeconds=12;f.state.combat!.index=2;f.state.combat!.remaining=1;f.pack.clocks[0].everyMinutes=.2;
    const r=f.call('combat_act',{action:'wait'},'last-pc',102);applyReceipt(f.state,r);expect(f.state.combat?.round).toBe(2);expect(f.state.elapsedMinutes).toBe(.2);expect(f.state.clocks.flood).toBe(1);expect(f.state.medicalRound).toBe(1);
    applyReceipt(f.state,f.call('combat_act',{action:'attack',targetId:'pc:101',bonus:0},'declare'));expect(f.state.elapsedMinutes).toBe(.2);expect(f.state.combat?.pending).not.toBeNull();
    delete f.state.combat!.roundSeconds;f.state.combat!.pending=null;f.state.combat!.index=2;f.state.combat!.remaining=1;
    applyReceipt(f.state,f.call('combat_act',{action:'wait'},'legacy-last',102));expect(f.state.elapsedMinutes).toBe(.2);expect(f.state.medicalRound).toBe(2);
  }finally{f.db.close();}
});

test('pre-dice review freezes both ordinary combat task outcomes and never regenerates prose after a failure',async()=>{
  const f=rig();f.state.combat!.index=1;f.state.combat!.remaining=1;f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);const turn=f.store.newTurn(f.state,input('push-door'));
  const branch=(text:string)=>({proposal:proposal([{type:'observe',text,audience:'all',refs:[],reason:'本次实际推门结果'}]),draft:{publicText:text,privateTexts:[]}});
  const ai=new ScriptAI(system=>system.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:{preparations:[],rule:{tool:'combat_task',args:{key:'custom',skill:'STR',bonus:0,opponentId:'npc:liang',opponentSkill:'STR',purpose:'推门',reason:'实际同场阻力'}},branches:{success:branch('门被推开了。'),failure:branch('门仍顶在原处。')}});
  try{const r=await new KeeperHarness(ai,f.store,{model:'a',reviewModel:'b',protocol:'transaction',rng:()=>80}).run(f.state,f.pack,turn);expect(ai.calls).toHaveLength(2);expect(r.draft.publicText).toContain('仍顶');expect(r.state.offers).toEqual({});expect(r.state.combat?.order[r.state.combat.index]).toBe('pc:102');}finally{f.db.close();}
});
