import {expect,test} from 'bun:test';
import {KeeperHarness} from '../../src/keeper/harness';
import type {TurnPlan} from '../../src/keeper/transaction';
import type {Random} from '../../src/keeper/rules';
import {MELEE_PROFILE_SOURCE} from '../../src/keeper/melee-equipment';
import {needsWorldTurn} from '../../src/keeper/aftermath';
import {fixture,input,proposal,ScriptAI} from './fixtures';

const approved={approved:true,issues:[]};
const roll80:Random=(_min,max)=>max===100?80:Math.min(8,max);
const plan=(rule:TurnPlan['rule']):TurnPlan=>({preparations:[],rule,branches:{default:{proposal:proposal(),draft:{publicText:'',privateTexts:[]}}}});
const attack=(attackId:string)=>({actorId:'npc:liang',action:'attack',attackId,targetId:'pc:101'});
const wait={actorId:'npc:liang',action:'wait'};
const intent=(quote:string)=>({decision:'defend',defense:'dodge',weapon:'unarmed',quote});
const harness=(f:ReturnType<typeof fixture>,ai:ScriptAI,rng:Random=roll80)=>new KeeperHarness(ai,f.store,{protocol:'transaction',reuseApprovedDefensePlans:true,model:'author',reviewModel:'review',rng});
async function staged(actions=[attack('claw'),attack('bite'),wait]){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.truths[0].text+=' PRIVATE-CHASE-CANARY';
  f.pack.chases=[{id:'road',name:'同场追逐',length:10,escapeAt:[],obstacles:[],refs:[f.pack.sources[0].id]}];
  f.pack.npcs[0].combat={hp:30,dex:90,fighting:30,dodge:30,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:2,profiles:['claw','bite'].map(id=>({id,name:id,skill:30,damage:'1',damageBonus:'0',impale:false,perRound:1}))};
  f.pack.npcs[0].chase={mov:9,dex:90,con:70,build:0,skills:{}};
  f.state.scenarioId=f.store.putPack(f.pack);f.state.chase={routeId:'road',round:1,roundSeconds:6,order:['npc:liang','pc:101','pc:102'],index:0,barrierHp:{},defensesUsed:{},participants:[
    {id:'pc:101',side:'fleeing',mov:7,dex:50,position:2,actions:1,remaining:1,delay:0,attacks:0,status:'active'},
    {id:'pc:102',side:'fleeing',mov:8,dex:45,position:3,actions:2,remaining:2,delay:0,attacks:0,status:'active'},
    {id:'npc:liang',side:'pursuer',mov:9,dex:90,position:2,actions:3,remaining:3,delay:0,attacks:0,status:'active'},
  ]};f.store.create(f.state);const t=f.store.newTurn(f.state,input('declared-chase'));
  const p=plan({tool:'chase_round',args:{key:'rule',actions,reason:'骰前审核同轮NPC次序与固定目标'}});
  const r=await harness(f,new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:p)).run(f.state,f.pack,t);f.store.commit(t,r.state,r.draft,r.audit);f.state=f.store.state(f.state.id)!;return f;
}

test('chase response: two small calls reuse only the approved suffix, retain its origin, and replay without models or dice',async()=>{
  const f=await staged(),i=input('quick-chase','我侧身闪避这次攻击。'),t=f.store.newTurn(f.state,i);let draws=0;
  const ai=new ScriptAI((s,p)=>{expect(JSON.stringify(p)).not.toContain('PRIVATE-CHASE-CANARY');expect(JSON.stringify(p).length).toBeLessThan(6000);expect(p.spatialContract.unit).toBe('chase-location');if(s.startsWith('只解释当前'))return intent(i.text);if(s.startsWith('你独立检查自然语言'))return approved;throw Error('no full Keeper on pure defense');});
  try{expect(f.state.chase!.continuation!.actions).toEqual([attack('bite'),wait]);const r=await harness(f,ai,(_min,max)=>{draws++;return max===100?80:Math.min(8,max);}).run(f.state,f.pack,t);
    expect(ai.calls).toHaveLength(2);expect((r.audit as any).protocol).toBe('chase-response-v1');expect(r.state.chase!.pendingCombat!.pending!.attackId).toBe('bite');expect(r.state.chase!.pendingCombat!.pending!.bonus).toBe(1);expect(r.state.chase!.continuation!.originTurnId).toBe('declared-chase');expect(r.state.chase!.continuation!.actions).toEqual([wait]);expect(r.draft.publicText).toContain('正在向');
    const replay=await harness(f,new ScriptAI(()=>{throw Error('no model on replay');}),()=>{throw Error('no new die on replay');}).run(f.state,f.pack,t);expect(replay.state).toEqual(r.state);expect(replay.draft).toEqual(r.draft);expect(draws).toBeGreaterThan(0);
    f.store.commit(t,r.state,r.draft,r.audit);const state=f.store.state(f.state.id)!,next=f.store.newTurn(state,input('second-chase',i.text)),last=await harness(f,ai).run(state,f.pack,next);expect(ai.calls).toHaveLength(4);expect((last.audit as any).protocol).toBe('chase-response-v1');expect(last.state.chase!.pendingCombat).toBeNull();expect(last.state.chase!.continuation).toBeUndefined();expect(last.state.chase!.order[last.state.chase!.index]).toBe('pc:101');expect(last.state.chase!.participants[0].remaining).toBe(1);expect(last.state.elapsedMinutes).toBe(0);
  }finally{f.db.close();}
});

test('quality default: even a pure defense gets the complete Keeper and source review unless the narrow protocol is explicitly enabled',async()=>{
  const f=await staged(),i=input('quality-defense','我侧身闪避。'),t=f.store.newTurn(f.state,i);
  const ai=new ScriptAI((s,p)=>{expect(s.startsWith('只解释当前')).toBe(false);if(s.includes('独立 CoC 回合事务'))return approved;expect(JSON.stringify(p.scenario)).toContain('PRIVATE-CHASE-CANARY');return plan({tool:'chase_defend',args:{key:'rule',defense:'dodge',following:[attack('bite'),wait],reason:'完整主持核对来源和真实处境'}});});
  try{const result=await new KeeperHarness(ai,f.store,{protocol:'transaction',model:'author',reviewModel:'review',rng:roll80}).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(2);expect((result.audit as any).protocol).toBe('transaction-v1');expect(result.state.chase!.pendingCombat!.pending!.attackId).toBe('bite');}
  finally{f.db.close();}
});

test('chase response: changed semantic state, missing proof or edited/reordered suffix delegates before the small intent call',async()=>{
  for(const change of ['hp','item','route','position','npc','notes','tail','order','missing','round']){const f=await staged();try{
    if(change==='hp')f.state.players[0].hp--;
    if(change==='item')f.state.players[0].inventory=[];
    if(change==='route')f.pack.chases![0].length++; // A new immutable pack also invalidates the proof.
    if(change==='route')f.state.scenarioId=f.store.putPack(f.pack);
    if(change==='position')f.state.chase!.participants[0].position++;
    if(change==='npc')f.state.npcHealth={liang:20};
    if(change==='notes')f.state.npcNotes.liang='动机已更新';
    if(change==='tail')f.state.chase!.continuation!.actions[0].targetId='pc:102';
    if(change==='order')f.state.chase!.continuation!.actions.reverse();
    if(change==='missing')delete f.state.chase!.continuation;
    if(change==='round')f.state.chase!.round++;
    const t=f.store.newTurn(f.state,input('stale-'+change,'我闪避。')),ai=new ScriptAI(s=>{expect(s.startsWith('只解释当前')).toBe(false);return s.includes('独立 CoC 回合事务')?approved:plan(null);});const r=await harness(f,ai).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(2);expect((r.audit as any).protocol).toBe('transaction-v1');expect(r.state.chase!.continuation).toBeUndefined();
  }finally{f.db.close();}}
});

test('chase response: creative rescue delegates to the full Keeper instead of dropping the extra action',async()=>{
  const f=await staged(),i=input('creative-chase','我一边闪避一边拉周宁退到沟后。'),t=f.store.newTurn(f.state,i);
  const ai=new ScriptAI(s=>s.startsWith('只解释当前')?{decision:'delegate'}:s.includes('独立 CoC 回合事务')?approved:plan(null));
  try{const r=await harness(f,ai).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(3);expect((r.audit as any).protocol).toBe('transaction-v1');expect(ai.calls[1].payload.scenario.truths[0].text).toContain('PRIVATE-CHASE-CANARY');}finally{f.db.close();}
});

test('chase response: an unregistered held object delegates and is registered before the actual counterattack',async()=>{
  const f=await staged(),i=input('flashlight-chase','我用手里的手电筒反击。'),t=f.store.newTurn(f.state,i);
  const ai=new ScriptAI((s,p)=>{if(s.startsWith('只解释当前'))return {decision:'delegate'};if(s.includes('独立 CoC 回合事务'))return approved;const source=p.ruleSources.find((r:any)=>r.document===MELEE_PROFILE_SOURCE.document);const value=plan({tool:'chase_defend',args:{key:'rule',defense:'fight_back',weapon:'手电筒',following:[attack('bite'),wait],reason:'保留玩家实际持物方法'}});value.preparations=[{type:'weapon_profile',userId:101,item:'手电筒',profileId:'small-club',refs:[source.id],reason:'合成来源已裁定该硬质短物件适用小型棍棒'}];return value;});
  try{const r=await harness(f,ai).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(3);expect((r.audit as any).protocol).toBe('transaction-v1');expect(r.state.players[0].weapons!.find(w=>w.name==='手电筒')!.damage).toBe('1d6');expect(f.store.receipts(t.id).find(x=>x.key==='rule')!.args.weapon).toBe('手电筒');}finally{f.db.close();}
});

test('chase response: review outage preserves an unapproved intent, then retry reviews once before any entropy',async()=>{
  const f=await staged(),i=input('review-outage-chase','我闪避。'),t=f.store.newTurn(f.state,i);let draws=0;
  const offline=new ScriptAI(s=>s.startsWith('只解释当前')?intent(i.text):Promise.reject(Error('review offline')));
  try{await expect(harness(f,offline,()=>{draws++;return 80;}).run(f.state,f.pack,t)).rejects.toThrow('已保存候选且未掷骰');expect(draws).toBe(0);expect(f.store.receipts(t.id)).toHaveLength(0);
    const recovered=new ScriptAI(s=>{expect(s.startsWith('你独立检查自然语言')).toBe(true);return approved;}),r=await harness(f,recovered).run(f.state,f.pack,t);expect(recovered.calls).toHaveLength(1);expect((r.audit as any).protocol).toBe('chase-response-v1');
  }finally{f.db.close();}
});

test('chase response: rejected interpretation receives a full review before drawing real dice',async()=>{
  const f=await staged(),i=input('reject-chase','我闪避。'),t=f.store.newTurn(f.state,i);let fullApproved=false;
  const ai=new ScriptAI(s=>{if(s.startsWith('只解释当前'))return {...intent(i.text),defense:'fight_back'};if(s.startsWith('你独立检查自然语言'))return {approved:false,issues:['不能把闪避改成反击']};if(s.includes('独立 CoC 回合事务')){fullApproved=true;return approved;}return plan({tool:'chase_defend',args:{key:'rule',defense:'dodge',following:[attack('bite'),wait],reason:'按玩家实际防御'}});});
  try{const r=await harness(f,ai,(_min,max)=>{expect(fullApproved).toBe(true);return max===100?80:Math.min(8,max);}).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(4);expect((r.audit as any).protocol).toBe('transaction-v1');}finally{f.db.close();}
});

test('chase response: an incapacitated target leaves the remaining NPC decision to the host',async()=>{
  const f=await staged([attack('claw'),attack('bite')]),i=input('ko-chase','我闪避。');try{f.state.players[0].hp=1;f.state.players[0].hpMax=20;
    // Rebind a real low-HP snapshot through a newly reviewed declaration, rather than forge the scope hash.
    delete f.state.chase!.pendingCombat;delete f.state.chase!.continuation;f.state.chase!.participants[2].remaining=3;f.state.chase!.participants[2].attacks=0;f.state.chase!.participants[2].attackUses={};const before=input('redeclared-chase'),declared=f.store.newTurn(f.state,before),value=plan({tool:'chase_round',args:{key:'rule',actions:[attack('claw'),attack('bite')],reason:'新的低HP状态先完整审查'}}),r0=await harness(f,new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:value)).run(f.state,f.pack,declared);f.store.commit(declared,r0.state,r0.draft,r0.audit);f.state=f.store.state(f.state.id)!;
    const t=f.store.newTurn(f.state,i),ai=new ScriptAI(s=>s.startsWith('只解释当前')?intent(i.text):approved),values=[20,90],r=await harness(f,ai,()=>values.shift()!).run(f.state,f.pack,t);expect((r.audit as any).protocol).toBe('chase-response-v1');expect(values).toHaveLength(0);expect(r.state.players[0].hp).toBe(0);expect(r.state.players[1].hp).toBe(11);expect(r.state.chase!.participants[2].remaining).toBe(2);expect(r.state.chase!.pendingCombat).toBeNull();expect(r.state.chase!.round).toBe(1);expect(needsWorldTurn(r.state)).toBe(true);
  }finally{f.db.close();}
});

test('chase response: resolving the last actual action of a round never runs the old suffix as new-round NPC actions',async()=>{
  const f=await staged();try{
    f.state.players[0].hp=1;f.state.players[0].hpMax=20;const c=f.state.chase!;delete c.pendingCombat;delete c.continuation;c.order=['pc:102','npc:liang','pc:101'];c.index=1;c.participants[1].remaining=0;c.participants[2].remaining=1;c.participants[2].attacks=0;c.participants[2].attackUses={};
    const value=plan({tool:'chase_round',args:{key:'rule',actions:[attack('claw'),attack('bite'),wait],reason:'最后一行动声明，未满足资格的后缀不得跨轮'}}),declared=f.store.newTurn(f.state,input('last-action-declared'));
    const first=await harness(f,new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:value)).run(f.state,f.pack,declared);f.store.commit(declared,first.state,first.draft,first.audit);f.state=f.store.state(f.state.id)!;
    const i=input('round-end-defense','我闪避。'),t=f.store.newTurn(f.state,i),ai=new ScriptAI(s=>s.startsWith('只解释当前')?intent(i.text):approved),values=[20,90];const r=await harness(f,ai,()=>values.shift()!).run(f.state,f.pack,t);
    expect((r.audit as any).protocol).toBe('chase-response-v1');expect(values).toHaveLength(0);expect(r.state.chase!.round).toBe(2);expect(r.state.chase!.order[r.state.chase!.index]).toBe('pc:102');expect(r.state.chase!.participants[2].remaining).toBe(3);expect(r.state.chase!.participants[2].attacks).toBe(0);expect(r.state.chase!.continuation).toBeUndefined();expect(r.state.elapsedMinutes).toBe(.1);
  }finally{f.db.close();}
});
