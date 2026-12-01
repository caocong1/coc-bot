import {expect,test} from 'bun:test';
import {fixture,input} from './fixtures';
import {needsWorldTurn,worldInput} from '../../src/keeper/aftermath';
import {executeTurnPlan,parseTurnPlan} from '../../src/keeper/transaction';
import {applyReceipt,makeRuleReceipt,type Random} from '../../src/keeper/rules';
import type {KeeperInput,KeeperState} from '../../src/keeper/types';

const noDice:Random=()=>{throw Error('no incidental die');};
function rig(incapacitated=true){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.chases=[{id:'road',name:'真实追逐位置',length:10,escapeAt:[],obstacles:[],refs:[f.pack.sources[0].id]}];f.pack.npcs[0].combat={hp:20,dex:80,fighting:30,dodge:30,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:2};f.pack.npcs[0].chase={mov:9,dex:80,con:70,build:0,skills:{}};
  if(incapacitated)f.state.players.forEach(p=>{p.hp=0;p.conditions=['昏迷'];});f.state.scenarioId=f.store.putPack(f.pack);
  f.state.chase={routeId:'road',round:1,roundSeconds:6,order:['npc:liang','pc:101','pc:102'],index:0,barrierHp:{},defensesUsed:{},participants:[
    {id:'pc:101',side:'fleeing',mov:7,dex:50,position:2,actions:1,remaining:incapacitated?0:1,delay:0,attacks:0,status:incapacitated?'out':'active'},
    {id:'pc:102',side:'fleeing',mov:8,dex:45,position:3,actions:2,remaining:incapacitated?0:2,delay:0,attacks:0,status:incapacitated?'out':'active'},
    {id:'npc:liang',side:'pursuer',mov:9,dex:80,position:0,actions:3,remaining:3,delay:0,attacks:0,status:'active'},
  ]};return f;
}
function plan(f:ReturnType<typeof rig>,s:KeeperState,i:KeeperInput,actions:unknown[],text=''){
  return parseTurnPlan({preparations:[],rule:{tool:'chase_round',args:{key:'rule',actions,reason:'已事前复核的NPC动机及实际路线行动'}},branches:{default:{proposal:{beat:{kind:'consequence',tension:4,reason:'真实NPC先攻，无PC代演',spotlight:[]},operations:[],usedReceiptIds:[],continuity:'保留实际位置、伤势与行动点'},draft:{publicText:text,privateTexts:[]}}}},s,i,{chase_round:'host NPC rules'});
}
const move=(to:number)=>({actorId:'npc:liang',action:'move',to}),wait={actorId:'npc:liang',action:'wait'};
function step(f:ReturnType<typeof rig>,actions:unknown[],rng=noDice){const s=f.store.state(f.state.id)??f.state,i=worldInput(s),existing=f.store.queued(s.id).find(t=>t.id===i.id),turn=existing?f.store.activate(existing,s):f.store.newTurn(s,i),r=executeTurnPlan(plan(f,s,i,actions),s,f.pack,i,rng);f.store.commit(turn,r.state,r.draft,{test:true});return f.store.state(s.id)!;}

test('chase world: healthy PCs need no fake repeat input for NPC initiative, and pending defense returns control',()=>{
  const f=rig(false);try{expect(needsWorldTurn(f.state)).toBe(true);const i=worldInput(f.state);expect(i.origin).toBe('host');expect(i.text).not.toContain('所有调查员均已失能');
    const r=executeTurnPlan(plan(f,f.state,i,[move(1),move(2),{actorId:'npc:liang',action:'attack',targetId:'pc:101'}]),f.state,f.pack,i,noDice);expect(r.state.chase?.pendingCombat?.pending?.targetUserId).toBe(101);expect(needsWorldTurn(r.state)).toBe(false);expect(r.draft.publicText).toContain('正在向');expect(r.state.players[0].hp).toBe(11);
  }finally{f.db.close();}
});

test('chase world: queue and positions persist atomically, and real NPC actions can end in actual total loss',()=>{
  const f=rig();try{f.store.create(f.state);let s=step(f,[move(1)]);expect(s.chase!.participants.map(p=>p.position)).toEqual([2,3,1]);expect(f.store.queued(s.id)).toHaveLength(1);expect(f.store.queued(s.id)[0].input.kind).toBe('world');expect(f.store.history(s.id,101,20).some(h=>h.role==='user')).toBe(false);
    const execute=(id:string)=>({actorId:'npc:liang',action:'execute',targetId:id,method:'合成来源明确的致死处置',ref:f.pack.sources[0].id});
    s=step(f,[move(2),execute('pc:101')]);expect(s.players[0].conditions).toContain('死亡');expect(s.players[1].conditions).not.toContain('死亡');expect(s.chase!.round).toBe(2);expect(s.elapsedMinutes).toBe(.1);expect(s.status).toBe('running');
    s=step(f,[move(3),execute('pc:102')]);expect(s.status).toBe('ended');expect(s.endReason).toBe('all-investigators-lost');expect(s.endingId).toBeNull();expect(s.chase).toBeNull();expect(f.store.queued(s.id)).toHaveLength(0);
  }finally{f.db.close();}
});

test('chase world: killing the paired target cannot erase a spent profile and permit the same claw twice against another body',()=>{
 for(const action of ['execute','finish']){const f=rig();try{f.pack.npcs[0].combat!.profiles=[{id:'claw',name:'爪击',skill:30,damage:'11',damageBonus:'0',impale:false,perRound:1},{id:'bite',name:'啃咬',skill:30,damage:'1',damageBonus:'0',impale:false,perRound:1}];f.state.chase!.participants.forEach(p=>p.position=0);if(action==='finish')f.state.players[0].hp=1;
 const call=(attackId:string,targetId:string,rng:Random=noDice)=>makeRuleReceipt('chase_round',{key:'rule',actions:[{actorId:'npc:liang',action,attackId,targetId,method:'测试来源明确的近身动作',ref:f.pack.sources[0].id}],reason:'每轮爪咬各一次，总攻击额度不是档案无限次'},f.state,worldInput(f.state),f.pack,rng);
 const first=call('claw','pc:101',()=>20);applyReceipt(f.state,first);expect(f.state.players[0].conditions).toContain('死亡');const p=f.state.chase!.participants.find(p=>p.id==='npc:liang')!;expect(p.attacks).toBe(1);expect(p.remaining).toBe(2);expect(p.attackUses?.claw).toBe(1);
 const before=structuredClone(f.state);let draws=0;expect(()=>call('claw','pc:102',()=>{draws++;return 20;})).toThrow('已用完');expect(draws).toBe(0);expect(f.state).toEqual(before);
 if(action==='execute'){const next=call('bite','pc:102');applyReceipt(f.state,next);expect(f.state.players[1].conditions).toContain('死亡');expect(f.state.chase).toBeNull();}
 }finally{f.db.close();}}
});

test('chase world: incapacity preserves a body at its actual position rather than silently deleting the chase',()=>{
  const f=rig();try{const s=executeTurnPlan(plan(f,f.state,worldInput(f.state),[wait]),f.state,f.pack,worldInput(f.state),noDice).state;expect(s.chase).not.toBeNull();expect(s.chase!.participants.slice(0,2).map(p=>p.position)).toEqual([2,3]);expect(s.elapsedMinutes).toBe(.1);expect(needsWorldTurn(s)).toBe(true);
  }finally{f.db.close();}
});

test('chase world: no fabricated player action/perception, fake host or out-of-range execution passes before dice',()=>{
  const f=rig();try{const i=worldInput(f.state);expect(()=>plan(f,f.state,{...i,origin:undefined},[wait])).toThrow();expect(()=>plan(f,f.state,i,[{actorId:'pc:101',action:'move'}])).toThrow('不能代PC');expect(()=>plan(f,f.state,i,[wait],'你看到敌人接近。')).toThrow('透视正文');
    const p=plan(f,f.state,i,[{actorId:'npc:liang',action:'execute',targetId:'pc:101',method:'远处不能碰到',ref:f.pack.sources[0].id}]);expect(()=>executeTurnPlan(p,f.state,f.pack,i,noDice)).toThrow('同一位置');
    f.state.chase!.index=1;expect(needsWorldTurn(f.state)).toBe(false);
  }finally{f.db.close();}
});

test('chase world: round-end dying still kills without automatic rescue or an NPC lethal quota',()=>{
  const f=rig();try{const patient=f.state.players[1];patient.conditions=['重伤','濒死'];patient.wound={id:'w',atMinute:0,firstAidAttempted:false,firstAidSuccess:false,medicineSuccess:false,dyingAfterRound:1};const r=executeTurnPlan(plan(f,f.state,worldInput(f.state),[wait]),f.state,f.pack,worldInput(f.state),()=>100);expect(r.state.players[1].conditions).toContain('死亡');expect(r.state.players[0].conditions).not.toContain('死亡');expect(r.state.status).toBe('running');
  }finally{f.db.close();}
});

test('chase world: real recovery returns a future PC initiative and never invents an action',()=>{
  const f=rig();try{const pc=f.state.players[0];pc.hp=5;pc.conditions=['疯狂昏厥','临时疯狂基础期'];pc.insanity={bout:6,remainingRounds:1,temporaryUntil:60};let r=executeTurnPlan(plan(f,f.state,worldInput(f.state),[wait]),f.state,f.pack,worldInput(f.state),noDice);expect(r.state.players[0].conditions).not.toContain('疯狂昏厥');expect(r.state.chase!.participants[0].status).toBe('active');expect(r.state.chase!.order[r.state.chase!.index]).toBe('npc:liang');
    const s=r.state;r=executeTurnPlan(plan(f,s,worldInput(s),[wait]),s,f.pack,worldInput(s),noDice);expect(r.state.chase!.order[r.state.chase!.index]).toBe('pc:101');expect(r.state.chase!.participants[0].remaining).toBe(1);expect(needsWorldTurn(r.state)).toBe(false);
  }finally{f.db.close();}
});

test('an incomplete approved NPC queue preserves its legal defense and hands the remaining decision to the host',()=>{
  const f=rig(false);try{f.state.chase!.participants[2].position=2;f.pack.npcs.push({...structuredClone(f.pack.npcs[0]),id:'liang2'});f.state.chase!.participants.push({...structuredClone(f.state.chase!.participants[2]),id:'npc:liang2',position:0});f.state.chase!.order.push('npc:liang2');
    const declared=makeRuleReceipt('chase_round',{key:'attack',actions:[{actorId:'npc:liang',action:'attack',targetId:'pc:101'}],reason:'当前攻击已宣告'},f.state,input('attack'),f.pack,noDice);applyReceipt(f.state,declared);f.state.players[0].hp=1;f.state.players[0].hpMax=20;const values=[20,90];
    const r=makeRuleReceipt('chase_defend',{key:'defend',defense:'dodge',following:[{actorId:'npc:liang',action:'attack',targetId:'pc:101'},{actorId:'npc:liang2',action:'move',to:1}],reason:'只冻结原目标，不在结果后换人'},f.state,input('defend'),f.pack,()=>values.shift()!);applyReceipt(f.state,r);expect(values).toHaveLength(0);expect(f.state.players[0].hp).toBe(0);expect(f.state.players[1].hp).toBe(11);expect(needsWorldTurn(f.state)).toBe(true);expect(f.state.chase!.participants[2].remaining).toBe(2);expect(f.state.chase!.participants[3].position).toBe(0);expect(f.state.chase!.participants[3].remaining).toBe(3);expect(r.result.after?.result.text).not.toMatch(/延误|预案|未攻击/);
  }finally{f.db.close();}
});
