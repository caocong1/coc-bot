import { expect,test } from 'bun:test';
import { KeeperHarness } from '../../src/keeper/harness';
import type { TurnPlan } from '../../src/keeper/transaction';
import { fixture,input,proposal,ScriptAI } from './fixtures';
import type {Random} from '../../src/keeper/rules';

const approved={approved:true,issues:[]};
const plan=(rule:TurnPlan['rule'],effects:NonNullable<TurnPlan['branches']['default']>['effects']=[]):TurnPlan=>({preparations:[],rule,branches:{default:{proposal:proposal(),draft:{publicText:'爪影逼近。',privateTexts:[]},effects}}});
const defend=(npcId='liang')=>plan({tool:'combat_defend',args:{key:'rule',defense:'dodge',weapon:'unarmed',reason:'玩家明确闪避'}},[{tool:'combat_act',when:'npc_turn',args:{key:'effect-0',npcId,action:'attack',attackId:'bite',targetId:'pc:101',reason:'预先批准的接续啃咬'}}]);
const roll80:Random=(_min,max)=>max===100?80:8;
const h=(f:ReturnType<typeof fixture>,ai:ScriptAI,rng?:Random)=>new KeeperHarness(ai,f.store,{protocol:'transaction',reuseApprovedDefensePlans:true,model:'author',reviewModel:'review',rng});
async function staged(){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.truths[0].text+=' PRIVATE-GM-CANARY';f.pack.npcs[0].combat={hp:30,dex:90,fighting:30,dodge:30,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:2,profiles:[{id:'claw',name:'爪击',skill:30,damage:'1',damageBonus:'0',impale:false,perRound:1},{id:'bite',name:'啃咬',skill:30,damage:'1',damageBonus:'0',impale:false,perRound:1}]};
  f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);const t=f.store.newTurn(f.state,input('declared'));
  const p=plan({tool:'combat_start',args:{key:'rule',npcIds:['liang'],players:[101,102],readied:[],reason:'真实近身交锋'}},['claw','bite'].map((attackId,index)=>({tool:'combat_act' as const,when:'npc_turn' as const,args:{key:`effect-${index}`,npcId:'liang',action:'attack',attackId,targetId:'pc:101',reason:'事前冻结的攻击次序与目标'}})));
  const r=await h(f,new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:p),()=>80).run(f.state,f.pack,t);f.store.commit(t,r.state,r.draft,r.audit);f.state=f.store.state(f.state.id)!;return f;
}
const intent=(text:string)=>({decision:'defend',defense:'dodge',weapon:'unarmed',quote:text});

test('pure defense uses two small isolated calls and reuses the approved NPC plan; replay has no model or new dice',async()=>{
  const f=await staged(),i=input('quick','我选择闪避这次攻击。'),t=f.store.newTurn(f.state,i);let draws=0;
  f.state.players[0].weapons=[];
  const ai=new ScriptAI((system,payload)=>{expect(JSON.stringify(payload)).not.toContain('PRIVATE-GM-CANARY');expect(JSON.stringify(payload).length).toBeLessThan(6000);expect(payload.methodContract.builtinMeleeWeapons).toContain('unarmed');expect(payload.methodContract.weaponUsedOnlyFor).toBe('fight_back');if(system.startsWith('只解释当前'))return intent(i.text);if(system.startsWith('你独立检查自然语言'))return approved;throw Error('must not regenerate the scene');});
  try{const result=await h(f,ai,()=>{draws++;return 80;}).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(2);expect((result.audit as any).protocol).toBe('combat-response-v1');expect(result.state.combat?.pending?.attackId).toBe('bite');expect(result.state.combat?.continuation?.originTurnId).toBe('declared');expect(result.draft.publicText).toContain('攻击');const count=draws;
    const replay=new ScriptAI(()=>{throw Error('no model on replay');});const again=await h(f,replay,()=>{throw Error('no fresh entropy');}).run(f.state,f.pack,t);expect(again.state).toEqual(result.state);expect(again.draft).toEqual(result.draft);expect(draws).toBe(count);
    expect(result.state.combat?.pending?.bonus).toBe(1);f.store.commit(t,result.state,result.draft,result.audit);const state=f.store.state(f.state.id)!,next=f.store.newTurn(state,input('last-attack',i.text));const last=await h(f,ai,roll80).run(state,f.pack,next);expect(ai.calls).toHaveLength(4);expect((last.audit as any).protocol).toBe('combat-response-v1');expect(last.state.combat?.order[last.state.combat.index]).toBe('pc:101');
  }finally{f.db.close();}
});

test('creative defense delegates to the full Keeper and still gets a full independent review',async()=>{
  const f=await staged(),i=input('creative','我一边闪避一边拉周宁退到门后。'),t=f.store.newTurn(f.state,i);
  const ai=new ScriptAI(s=>s.startsWith('只解释当前')?{decision:'delegate'}:s.includes('独立 CoC 回合事务')?approved:defend());
  try{const r=await h(f,ai,()=>80).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(3);expect((r.audit as any).protocol).toBe('transaction-v1');expect(ai.calls[1].payload.scenario.truths[0].text).toContain('PRIVATE-GM-CANARY');}finally{f.db.close();}
});

test('fast review outage saves an unapproved intent and retry only reviews it before drawing dice',async()=>{
  const f=await staged(),i=input('outage','我闪避。'),t=f.store.newTurn(f.state,i);let draws=0;
  const offline=new ScriptAI(s=>s.startsWith('只解释当前')?intent(i.text):Promise.reject(Error('offline')));
  try{await expect(h(f,offline,()=>{draws++;return 80;}).run(f.state,f.pack,t)).rejects.toThrow('已保存候选且未掷骰');expect(draws).toBe(0);expect(f.store.receipts(t.id)).toHaveLength(0);
    const recovered=new ScriptAI(s=>{expect(s.startsWith('你独立检查自然语言')).toBe(true);return approved;});const r=await h(f,recovered,()=>{draws++;return 80;}).run(f.state,f.pack,t);expect(recovered.calls).toHaveLength(1);expect(draws).toBeGreaterThan(0);expect((r.audit as any).protocol).toBe('combat-response-v1');
  }finally{f.db.close();}
});

test('a stale scope or edited future action cannot obtain fast authority from another approved plan',async()=>{
  for(const change of ['scope','effect']){const f=await staged();if(change==='scope')f.state.npcNotes.test='新的实际变化';else f.state.combat!.continuation!.effects[0].args.targetId='pc:999';const t=f.store.newTurn(f.state,input(`stale-${change}`,'我闪避。'));const ai=new ScriptAI(s=>{expect(s.startsWith('只解释当前')).toBe(false);return s.includes('独立 CoC 回合事务')?approved:plan(null);});
    try{const r=await h(f,ai).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(2);expect((r.audit as any).protocol).toBe('transaction-v1');expect(r.state.combat?.continuation).toBeUndefined();}finally{f.db.close();}
  }
});

test('intent reviewer rejection cannot spend dice under the rejected interpretation',async()=>{
  const f=await staged(),i=input('reject','我闪避。'),t=f.store.newTurn(f.state,i);let fullApproved=false;
  const ai=new ScriptAI(s=>{if(s.startsWith('只解释当前'))return {...intent(i.text),defense:'fight_back'};if(s.startsWith('你独立检查自然语言'))return {approved:false,issues:['原输入是闪避，不是反击']};if(s.includes('独立 CoC 回合事务')){fullApproved=true;return approved;}return defend();});
  try{const r=await h(f,ai,()=>{expect(fullApproved).toBe(true);return 80;}).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(4);expect((r.audit as any).protocol).toBe('transaction-v1');}finally{f.db.close();}
});
