import {expect,test} from 'bun:test';
import {fixture,input,ScriptAI,proposal} from './fixtures';
import {KeeperHarness} from '../../src/keeper/harness';
import {applyReceipt,makeRuleReceipt,type Random} from '../../src/keeper/rules';
import {executeTurnPlan,parseTurnPlan,transactionRuleTools} from '../../src/keeper/transaction';
import {receiptPresentation} from '../../src/keeper/presentation';

const safe:Random=(_min,max)=>max===100?90:max;
function rig(){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.chases=[{id:'road',name:'接续路段',length:10,escapeAt:[],obstacles:[],refs:[f.pack.sources[0].id]}];
  f.pack.npcs[0].combat={hp:20,dex:80,fighting:30,dodge:30,armor:0,damage:'4',damageBonus:'0',impale:false,attacks:2};f.pack.npcs[0].chase={mov:9,dex:80,con:70,build:0,skills:{}};
  f.state.players[0].skills.闪避=80;f.state.chase={routeId:'road',round:1,roundSeconds:6,order:['npc:liang','pc:101','pc:102'],index:0,barrierHp:{},defensesUsed:{},participants:[
    {id:'pc:101',side:'fleeing',mov:7,dex:50,position:2,actions:1,remaining:1,delay:0,attacks:0,status:'active'},
    {id:'pc:102',side:'fleeing',mov:8,dex:45,position:2,actions:2,remaining:2,delay:0,attacks:0,status:'active'},
    {id:'npc:liang',side:'pursuer',mov:9,dex:80,position:2,actions:3,remaining:3,delay:0,attacks:0,status:'active'},
  ]};return f;
}
const attack={actorId:'npc:liang',action:'attack',targetId:'pc:101'},wait={actorId:'npc:liang',action:'wait'};
function declareAttack(f:ReturnType<typeof rig>){applyReceipt(f.state,makeRuleReceipt('chase_round',{key:'rule',actions:[attack],reason:'当前敌人按原档案宣告攻击'},f.state,input('attack'),f.pack,()=>{throw Error('no roll on declaration');}));expect(f.state.chase!.pendingCombat?.pending?.targetUserId).toBe(101);}
function defend(f:ReturnType<typeof rig>,following:unknown[],rng=safe){return makeRuleReceipt('chase_defend',{key:'rule',defense:'dodge',weapon:'unarmed',following,reason:'骰前固定的防御及同轮NPC预案'},f.state,input('defend','我侧身闪避。'),f.pack,rng);}

test('chase preview: an invalid suffix retains the current NPC allowance and exposes the automatic host transaction, without skipping initiative',async()=>{
 const f=rig();try{f.state.players[0].hp=1;declareAttack(f);f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);const t=f.store.newTurn(f.state,input('followup-world','我闪避。'));
 let sawWorld=false;const branch=(text:string)=>({proposal:proposal(),draft:{publicText:text,privateTexts:[]}});
 const ai=new ScriptAI((s,p)=>{if(s.includes('独立 CoC 回合事务')){const hit=p.previews.find((v:any)=>v.branch==='hit');expect(hit.hostFollowup.worldTurn).toBe(true);expect(hit.hostFollowup.currentActorId).toBe('npc:liang');sawWorld=true;return{approved:true,issues:[]};}return{preparations:[],rule:{tool:'chase_defend',args:{key:'rule',defense:'dodge',weapon:'unarmed',following:[attack],reason:'后缀只在目标仍能防御时执行，否则保留NPC额度交新宿主事务'}},branches:{hit:branch('攻击触及了你。'),avoided:branch('这次攻击没有碰到你。')}};});
 const values=[10,90],r=await new KeeperHarness(ai,f.store,{protocol:'transaction',model:'author',reviewModel:'review',rng:()=>{const value=values.shift();if(value===undefined)throw Error('no extra entropy');return value;}}).run(f.state,f.pack,t);
 expect(sawWorld).toBe(true);expect(values).toHaveLength(0);expect(r.state.players[0].hp).toBe(0);expect(r.state.chase!.order[r.state.chase!.index]).toBe('npc:liang');expect(r.state.chase!.participants[2].remaining).toBe(2);expect(r.state.players[1].hp).toBe(11);
 f.store.commit(t,r.state,r.draft,r.audit);expect(f.store.queued(f.state.id).filter(t=>t.input.kind==='world')).toHaveLength(1);
 }finally{f.db.close();}
});

test('chase following: one defense continues to the next declared attack with real counters and no extra player input',()=>{
  const f=rig();try{declareAttack(f);let draws=0;const before=structuredClone(f.state),r=defend(f,[attack,wait],(_min,max)=>{draws++;return max===100?90:max;});applyReceipt(f.state,r);
    expect(draws).toBe(2);expect(r.result.after?.tool).toBe('chase_round');expect(f.state.chase!.pendingCombat!.pending!.declaredInTurn).toBe('defend');expect(f.state.chase!.pendingCombat!.pending!.bonus).toBe(1);expect(f.state.chase!.defensesUsed!['pc:101']).toBe(1);expect(f.state.chase!.participants[2].attacks).toBe(2);expect(f.state.elapsedMinutes).toBe(0);expect(receiptPresentation(r,before).text).toContain('正在向');
    const replay=structuredClone(before);applyReceipt(replay,structuredClone(r));expect(replay).toEqual(f.state);
  }finally{f.db.close();}
});

test('chase following: a frozen stop reaches the next PC without consuming that PC decision',()=>{
  const f=rig();try{declareAttack(f);applyReceipt(f.state,defend(f,[wait]));expect(f.state.chase!.order[f.state.chase!.index]).toBe('pc:101');expect(f.state.chase!.participants[0].remaining).toBe(1);expect(f.state.chase!.pendingCombat).toBeNull();expect(f.state.chase!.round).toBe(1);}finally{f.db.close();}
});

test('chase following: a now-incapacitated declared target is skipped without a new target or die',()=>{
  const f=rig();try{f.state.players[0].hp=1;f.state.players[0].hpMax=20;declareAttack(f);let values=[20,90],draws=0;const r=defend(f,[attack,wait],()=>{draws++;return values.shift()!;});applyReceipt(f.state,r);
    expect(draws).toBe(2);expect(f.state.players[0].hp).toBe(0);expect(f.state.players[1].hp).toBe(11);expect(f.state.chase!.order[f.state.chase!.index]).toBe('pc:102');expect(r.result.after?.args.actions).toEqual([attack,wait]);expect(f.state.chase!.participants[2].attacks).toBe(1);expect(r.result.after?.result.text).not.toMatch(/预案|延误/);
  }finally{f.db.close();}
});

test('chase following: PC control, an outside NPC or split audiences are rejected before the defense roll',()=>{
  for(const kind of ['pc','outside','split']){const f=rig();try{declareAttack(f);if(kind==='split')f.state.players[1].sceneId='archive';const following=kind==='pc'?[{actorId:'pc:102',action:'move'}]:kind==='outside'?[{actorId:'npc:missing',action:'wait'}]:[wait];let draws=0;
    expect(()=>defend(f,following,()=>{draws++;return 20;})).toThrow();expect(draws).toBe(0);
  }finally{f.db.close();}}
});

test('a failed barrier preserves its actual dice and remaining AP when later frozen movement is no longer possible',()=>{
  for(const next of [{actorId:'pc:101',action:'move',to:6},{actorId:'pc:101',action:'move',to:5,skill:'攀爬',spend:2}]){
    const f=rig();try{const c=f.state.chase!,p=c.participants[0];c.index=1;p.position=4;p.actions=4;p.remaining=4;f.state.players[0].skills.攀爬=10;
      f.pack.chases![0].obstacles=[{id:'gate',name:'围门',at:5,kind:'barrier',skills:['攀爬'],difficulty:'regular',damage:'0',hp:5,refs:[f.pack.sources[0].id]}];c.barrierHp.gate=5;const values=[90,1];let draws=0;
      const r=makeRuleReceipt('chase_round',{key:'rule',reason:'先尝试翻门，后续移动仍须符合实际位置和行动点',actions:[{actorId:'pc:101',action:'move',to:5,skill:'攀爬'},next]},f.state,input('barrier'),f.pack,()=>{draws++;return values.shift()!;});applyReceipt(f.state,r);
      expect(draws).toBe(2);expect(values).toHaveLength(0);expect(f.state.chase!.participants[0].position).toBe(4);expect(f.state.chase!.participants[0].remaining).toBe(2);expect(f.state.chase!.participants[0].delay).toBe(0);expect(f.state.chase!.order[f.state.chase!.index]).toBe('pc:101');expect(f.state.elapsedMinutes).toBe(0);expect(r.result.text).toContain('仍被障碍阻挡');expect(r.result.text).not.toContain('预案');
      expect(()=>makeRuleReceipt('chase_round',{key:'invalid',reason:'第一步无效仍应拒绝',actions:[next]},f.state,input('invalid'),f.pack,()=>{throw Error('invalid first step must not roll');})).toThrow();
    }finally{f.db.close();}
  }
});

test('chase following: completing a round never executes the frozen queue as fresh next-round NPC actions',()=>{
  const f=rig();try{f.state.chase!.order=['pc:102','npc:liang','pc:101'];f.state.chase!.index=1;f.state.chase!.participants[1].remaining=0;f.state.chase!.participants[2].remaining=1;f.state.players[0].hp=1;f.state.players[0].hpMax=20;declareAttack(f);const values=[20,90];const r=defend(f,[attack,wait],()=>values.shift()!);applyReceipt(f.state,r);
    expect(r.result.after).toBeUndefined();expect(f.state.chase!.round).toBe(2);expect(f.state.medicalRound).toBe(1);expect(f.state.elapsedMinutes).toBe(.1);expect(f.state.chase!.participants[2].attacks).toBe(0);
  }finally{f.db.close();}
});

test('chase damage: an attached NPC uses maintain once against an incapacitated body and cannot wait or add raw harm',()=>{
  const f=rig();try{const n=f.pack.npcs[0];n.combat!.profiles=[{id:'bite',name:'咬住',skill:30,damage:'1d6',damageBonus:'0',impale:false,perRound:1,attachment:{strength:60,damage:'1d4'}}];f.state.chase!.round=2;f.state.players[0].hp=0;f.state.players[0].conditions=['昏迷'];f.state.chase!.participants[0].status='out';f.state.bites=[{npcId:'liang',targetUserId:101,strength:60,damage:'1d4',attachedRound:1}];
    const args={key:'rule',reason:'NPC按原咬住档案维持',actions:[{actorId:'npc:liang',action:'maintain',targetId:'pc:101',attackId:'bite'}]};
    expect(()=>makeRuleReceipt('chase_round',{key:'wait',actions:[wait],reason:'不能跳过持续后果'},f.state,input('w'),f.pack,safe)).toThrow('maintain');
    const r=makeRuleReceipt('chase_round',args,f.state,input('maintain'),f.pack,(_min,max)=>max);applyReceipt(f.state,r);expect(f.state.bites![0].attachedRound).toBe(2);expect(f.state.players[0].conditions).not.toContain('死亡');expect(f.state.chase!.participants[2].remaining).toBe(0);
    f.state.chase!.index=0;f.state.chase!.participants[2].remaining=3;expect(()=>makeRuleReceipt('chase_round',args,f.state,input('again'),f.pack,()=>{throw Error('no extra die');})).toThrow('已维持');
    expect(()=>makeRuleReceipt('harm',{key:'raw',formula:'1d4',ignoreArmor:false,ref:f.pack.sources[0].id,reason:'试图在换轮额外扣一次'},f.state,input('raw'),f.pack,safe)).toThrow('不能旁路');expect(transactionRuleTools({harm:'damage',chase_round:'chase'},f.state).harm).toBeUndefined();
  }finally{f.db.close();}
});

test('chase damage: a sourced zero-HP execution uses actual NPC action instead of arbitrary HP subtraction',()=>{
  const f=rig();try{f.state.players[0].hp=0;f.state.players[0].conditions=['昏迷'];f.state.chase!.participants[0].status='out';const r=makeRuleReceipt('chase_round',{key:'rule',actions:[{actorId:'npc:liang',action:'execute',targetId:'pc:101',method:'现场已复核的明确致死方法',ref:f.pack.sources[0].id}],reason:'合成来源已事前固定资格与NPC动机'},f.state,input('execute'),f.pack,()=>{throw Error('qualified execution has no attack roll');});applyReceipt(f.state,r);expect(f.state.players[0].conditions).toContain('死亡');expect(f.state.chase!.participants[2].remaining).toBe(2);expect(f.state.chase!.participants[2].attacks).toBe(1);expect(f.state.players[1].hp).toBe(11);
  }finally{f.db.close();}
});

test('empty public text beside an observation reference is losslessly normalized, while nonempty competing text stays invalid',()=>{
  const f=rig();try{const value={preparations:[],rule:null,branches:{default:{proposal:{beat:{kind:'pressure',tension:3,reason:'当前动作',spotlight:[101]},operations:[{type:'observe',text:'他侧身让开。',audience:'all',refs:[],reason:'演出已明确的身体动作'}],usedReceiptIds:[],continuity:'不增加结果'},draft:{publicText:'',publicFromObservation:0,privateTexts:[]}}}};expect(parseTurnPlan(value,f.state,input(),{}).branches.default?.draft.publicText).toBe('他侧身让开。');value.branches.default.draft.publicText='不同的叙述';expect(()=>parseTurnPlan(value,f.state,input(),{})).toThrow('只能选一个');
  }finally{f.db.close();}
});

function narratedDefense(defense:'dodge'|'fight_back'){
  const branch=(text:string)=>({proposal:{beat:{kind:'pressure',tension:4,reason:'实际交锋结果',spotlight:[101]},operations:[],usedReceiptIds:[],continuity:'只描述本次接触，不保证生还或敌人死亡'},draft:{publicText:text,privateTexts:[]}});
  const branches:Record<string,unknown>={hit:branch('这一击落到了身上。'),avoided:branch('这一击没有命中。')};if(defense==='fight_back')branches.counter=branch('你反击时接触到对方。');
  return {preparations:[],rule:{tool:'chase_defend',args:{key:'rule',defense,weapon:'unarmed',following:[wait],reason:'骰前固定不同接触结果的正文'}},branches};
}
test('defense narration selects the frozen hit, avoided or counter prose from the actual opposed result',()=>{
  for(const [defense,values,outcome] of [['dodge',[20,90],'hit'],['dodge',[90,90],'avoided'],['fight_back',[90,20,1],'counter']] as const){const f=rig();try{f.state.players[0].skills.格斗=80;declareAttack(f);const value=narratedDefense(defense),plan=parseTurnPlan(value,f.state,input('defend'),{chase_defend:'近战防御合同'});let cursor=0;
    const done=executeTurnPlan(plan,f.state,f.pack,input('defend'),()=>values[cursor++]!);expect(done.branch).toBe(outcome);expect(done.receipts.find(r=>r.key==='rule')?.result.combatOutcome).toBe(outcome);expect(done.draft.publicText).toContain(outcome==='hit'?'落到了身上':outcome==='counter'?'反击时接触':'没有命中');expect(done.state.players[0].hp).toBe(outcome==='hit'?7:11);expect(cursor).toBe(values.length);
  }finally{f.db.close();}}
});
test('armor negating all damage keeps the hit narrative, and old default defense plans still preserve their dice contract',()=>{
  const f=rig();try{f.state.players[0].armor=10;declareAttack(f);const plan=parseTurnPlan(narratedDefense('dodge'),f.state,input('defend'),{chase_defend:'合同'});const values=[20,90];const done=executeTurnPlan(plan,f.state,f.pack,input('defend'),()=>values.shift()!);expect(done.branch).toBe('hit');expect(done.state.players[0].hp).toBe(11);
    const legacy=narratedDefense('dodge');legacy.branches={default:legacy.branches.avoided};const old=parseTurnPlan(legacy,f.state,input('defend'),{chase_defend:'合同'}),oldValues=[20,90];const replay=executeTurnPlan(old,f.state,f.pack,input('defend'),()=>oldValues.shift()!);expect(replay.branch).toBe('default');expect(replay.state.players[0].hp).toBe(11);expect(oldValues).toHaveLength(0);
  }finally{f.db.close();}
});
test('defense narration rejects missing result branches, an extra counter for dodge and firearm misuse before any roll',()=>{
  const f=rig();try{declareAttack(f);const value=narratedDefense('dodge');expect(()=>parseTurnPlan({...value,branches:{avoided:value.branches.avoided}},f.state,input('defend'),{chase_defend:'合同'})).toThrow('需要且只需要');expect(()=>parseTurnPlan({...value,branches:{...value.branches,counter:value.branches.avoided}},f.state,input('defend'),{chase_defend:'合同'})).toThrow('需要且只需要');f.state.chase!.pendingCombat!.pending!.firearm=true;expect(()=>parseTurnPlan(value,f.state,input('defend'),{chase_defend:'合同'})).toThrow('需要且只需要');
  }finally{f.db.close();}
});
