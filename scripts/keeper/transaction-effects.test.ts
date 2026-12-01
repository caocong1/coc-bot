import { expect, test } from 'bun:test';
import { KeeperHarness, KEEPER_TOOLS } from '../../src/keeper/harness';
import { executeTurnPlan,parseTurnPlan, type TurnPlan } from '../../src/keeper/transaction';
import { makeRuleReceipt, applyReceipt } from '../../src/keeper/rules';
import { fixture, ScriptAI, input, proposal } from './fixtures';

const quiet=():TurnPlan=>({preparations:[],rule:null,branches:{default:{proposal:proposal(),draft:{publicText:'门厅暂时安静下来。',privateTexts:[]}}}});
const run=(f:ReturnType<typeof fixture>,ai:ScriptAI,rng?:()=>number)=>new KeeperHarness(ai,f.store,{protocol:'transaction',model:'author',reviewModel:'review',rng});

test('a private NPC continuation reaches the actual attacked player without leaking it to a distant line',()=>{
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:20,dex:80,fighting:30,dodge:30,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:1};f.state.players.push({...structuredClone(f.state.players[0]),userId:103,name:'远处调查员',sceneId:'archive'});f.state.combat={round:1,order:['pc:101','npc:liang','pc:102'],index:0,remaining:1,skip:[],pending:null};
  const p=quiet();p.rule={tool:'combat_act',args:{key:'rule',action:'wait',reason:'本人暂不攻击'}};p.branches.default!.draft={publicText:'',privateTexts:[]};p.branches.default!.effects=[{tool:'combat_act',when:'npc_turn',args:{key:'effect-0',npcId:'liang',action:'attack',targetId:'pc:102',reason:'实际攻击周宁'}}];
  try{const r=executeTurnPlan(p,f.state,f.pack,input('private-target'),()=>80);expect(r.draft.publicText).toBe('');expect(r.draft.privateTexts.find(t=>t.userId===102)?.text).toContain('发起攻击');expect(r.draft.privateTexts.some(t=>t.userId===103)).toBe(false);}finally{f.db.close();}
});

test('conditional NPC effects bind their executor even when a felled target leaves the prior NPC action unspent',()=>{
  const f=fixture();f.pack=structuredClone(f.pack);const combat={hp:20,dex:80,fighting:90,dodge:30,armor:0,damage:'20',damageBonus:'0',impale:false,attacks:2,profiles:[{id:'claw',name:'爪击',skill:90,damage:'20',damageBonus:'0',impale:false,perRound:1},{id:'bite',name:'啃咬',skill:90,damage:'1d6',damageBonus:'0',impale:false,perRound:1}]};f.pack.npcs[0].combat=combat;f.pack.npcs.push({...structuredClone(f.pack.npcs[0]),id:'other'});
  f.state.combat={round:1,order:['npc:liang','npc:other','pc:101','pc:102'],index:0,remaining:2,skip:[],pending:{attackerId:'npc:liang',targetUserId:101,bonus:0,declaredInTurn:'previous',attackId:'claw'},attacksUsed:{'npc:liang':{claw:1}}};
  const p=quiet();p.rule={tool:'combat_defend',args:{key:'rule',defense:'dodge',weapon:'unarmed',reason:'本人选择闪避'}};p.branches.default!.effects=[{tool:'combat_act',when:'npc_turn',args:{key:'a',npcId:'liang',action:'attack',attackId:'bite',targetId:'pc:101',reason:'原目标'}},{tool:'combat_act',when:'npc_turn',args:{key:'b',npcId:'other',action:'attack',attackId:'claw',targetId:'pc:102',reason:'只供下一NPC'}},{tool:'combat_act',when:'npc_turn',args:{key:'c',npcId:'liang',action:'attack',attackId:'bite',targetId:'pc:102',reason:'事先声明的同场备选'}}];
  try{const parsed=parseTurnPlan(p,f.state,input('bound'),KEEPER_TOOLS);let dice=[1,100];const result=executeTurnPlan(parsed,f.state,f.pack,input('bound'),(min,max)=>dice.shift()??min);expect(result.state.players[0].conditions).toContain('死亡');expect(result.state.combat?.pending).toMatchObject({attackerId:'npc:liang',targetUserId:102,attackId:'bite'});expect(result.receipts.filter(r=>r.tool!=='prepare_action')).toHaveLength(2);delete p.branches.default!.effects[0].args.npcId;expect(()=>parseTurnPlan(p,f.state,input('missing-owner'),KEEPER_TOOLS)).toThrow('多NPC');expect(()=>parseTurnPlan(p,f.state,input('legacy'),KEEPER_TOOLS,true)).not.toThrow();}finally{f.db.close();}
});

test('NPC continuation skips a target felled by the main counterattack and can use a predeclared living alternative',()=>{
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:20,dex:80,fighting:90,dodge:30,armor:0,damage:'20',damageBonus:'0',impale:false,attacks:1};f.state.combat={round:1,order:['pc:101','npc:liang','pc:102'],index:0,remaining:1,skip:[],pending:null};
  const plan=quiet();plan.rule={tool:'combat_act',args:{key:'rule',action:'attack',targetId:'npc:liang',weapon:'unarmed',defense:'fight_back',bonus:0,reason:'实际近战挥击'}};
  plan.branches.default!.draft.publicText='手臂相撞，利爪迎上了挥出的拳头。';plan.branches.default!.effects=[101,102].map((targetId,index)=>({tool:'combat_act',when:'npc_turn',args:{key:`effect-${index}`,action:'attack',targetId:`pc:${targetId}`,bonus:0,reason:'预先声明：优先原目标，否则攻击仍在场的另一名调查员'}}));
  let values=[100,1];try{const result=executeTurnPlan(plan,f.state,f.pack,input('counter'),(min,max)=>values.shift()??min);expect(result.state.players[0].conditions).toContain('死亡');expect(result.state.combat?.pending?.targetUserId).toBe(102);expect(result.receipts.filter(r=>r.tool==='combat_act')).toHaveLength(2);}finally{f.db.close();}
});
test('review outage caches an unapproved candidate; retry reviews it without author regeneration or early RNG',async()=>{
  const f=fixture();f.store.create(f.state);const t=f.store.newTurn(f.state,input('outage'));let draws=0;
  const offline=new ScriptAI((s)=>s.includes('独立 CoC 回合事务')?Promise.reject(Error('offline')):quiet());
  try{
    await expect(run(f,offline,()=>{draws++;return 80;}).run(f.state,f.pack,t)).rejects.toThrow('已保存待审候选');expect(offline.calls).toHaveLength(2);expect(f.store.candidatePlan(t.id)).not.toBeNull();expect(f.store.approvedPlan(t.id)).toBeNull();expect(draws).toBe(0);
    const restored=new ScriptAI(s=>{if(!s.includes('独立 CoC 回合事务'))throw Error('must not regenerate');return {approved:true,issues:[]};});
    const result=await run(f,restored).run(f.state,f.pack,t);expect(restored.calls).toHaveLength(1);expect(result.draft.publicText).toContain('安静');expect(f.store.candidatePlan(t.id)).toBeNull();
  }finally{f.db.close();}
});
test('cached candidate is not approval: semantic rejection still needs correction and a new independent review',async()=>{
  const f=fixture();f.store.create(f.state);const t=f.store.newTurn(f.state,input('not-approved'));f.store.saveCandidate(t,quiet());let reviews=0;
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:++reviews===2,issues:reviews===1?['需要修正现场描述']:[]}:quiet());
  try{await run(f,ai).run(f.state,f.pack,t);expect(ai.calls).toHaveLength(3);expect(reviews).toBe(2);}finally{f.db.close();}
});
test('a failed pushed action can really kill in the same committed turn, with no extra player input',async()=>{
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.sources.push({id:'lethal-platform',document:'原创机械压力夹具',text:'攀过检修平台失败可停手；孤注一掷再失败会坠入齿轮，造成20点伤害。'});f.state.players[0].skills['攀爬']=40;
  const failed=makeRuleReceipt('check',{key:'first',skill:'攀爬',difficulty:'regular',bonus:0,purpose:'攀过检修平台',success:'抓到上沿',failure:'暂未越过',pushFailure:'坠入齿轮造成20伤害',category:'skill'},f.state,input('first'),f.pack,()=>80);applyReceipt(f.state,failed);f.store.create(f.state);const t=f.store.newTurn(f.state,input('push','沿侧面支架攀过','push'));
  const plan:TurnPlan={preparations:[],rule:{tool:'resolve_failure',args:{key:'rule',choice:'push',method:'沿侧面支架攀过'}},branches:{success:{proposal:proposal(),draft:{publicText:'你抓住了平台上沿。',privateTexts:[]}},failure:{proposal:proposal(),draft:{publicText:'支架在脚下断裂，下面是运转的齿轮。',privateTexts:[]},effects:[{tool:'harm',args:{key:'effect-0',formula:'20',ignoreArmor:false,ref:'lethal-platform',reason:'来源明确的坠入齿轮'},when:'always'}]}}};
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:plan);
  try{const result=await run(f,ai,()=>80).run(f.state,f.pack,t);expect(result.state.players[0].hp).toBe(0);expect(result.state.players[0].conditions).toContain('死亡');expect(result.draft.publicText).toContain('死亡');expect(result.state.offers).toEqual({});expect(f.store.receipts(t.id).map(r=>r.tool)).toEqual(['resolve_failure','harm']);}finally{f.db.close();}
});
test('SAN consequences for co-located witnesses use their own cards, without automatically sharing private knowledge',async()=>{
  const f=fixture();f.store.create(f.state);const t=f.store.newTurn(f.state,input('witness'));const p=quiet();p.branches.default!.effects=[101,102].map((targetId,index)=>({tool:'sanity',targetId,when:'alive',args:{key:`effect-${index}`,successLoss:'0',failureLoss:'1',ref:'radio-truth',exposure:'same-visible-event',reason:'同一现场事件的实际目击者'}}));
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:p);
  try{const r=await run(f,ai,()=>80).run(f.state,f.pack,t);expect(r.state.players.map(p=>p.san)).toEqual(f.state.players.map(p=>p.san-1));expect(r.state.sanityExposures).toHaveLength(2);expect(f.store.receipts(t.id).map(r=>r.result.userId)).toEqual([101,102]);}finally{f.db.close();}
});
test('a crash after secondary dice but before receipt insertion resumes from its exact stream position',async()=>{
  const f=fixture();f.store.create(f.state);const t=f.store.newTurn(f.state,input('partial-effect'));const p=quiet();p.rule={tool:'harm',args:{key:'rule',formula:'1d2',ignoreArmor:true,ref:'radio-machine',reason:'已发生的轻微电击'}};p.branches.default!.effects=[{tool:'sanity',when:'alive',args:{key:'effect-0',successLoss:'0',failureLoss:'1',ref:'radio-truth',exposure:'stream-case',reason:'已经目击的异常'}}];
  f.store.approvePlan(t,p,{});let interrupted:any;
  try{
    expect(()=>executeTurnPlan(p,f.state,f.pack,t.input,f.store.turnRandom(t.id),(key,tool,args,generate)=>{
      if(key==='effect-0'){interrupted=generate();throw Error('simulated storage interruption');}
      return f.store.receipt(t.id,key,tool,args,generate);
    })).toThrow('storage interruption');
    const first=f.store.receipts(t.id).find(r=>r.tool==='harm')!;expect(first.rngEnd).toBe(1);expect(interrupted.rngEnd).toBe(2);
    const ai=new ScriptAI(()=>{throw Error('approved exact plan must replay');});const result=await run(f,ai).run(f.state,f.pack,t);
    expect(f.store.receipts(t.id).find(r=>r.tool==='sanity')?.result.roll).toBe(interrupted.result.roll);expect(result.state.players[0].hp).toBe(f.state.players[0].hp-first.result.hpLoss!);expect(ai.calls).toHaveLength(0);
  }finally{f.db.close();}
});
test('indirect immutable source references expand; runtime observations never acquire source authority',async()=>{
  const f=fixture();f.store.create(f.state);const t=f.store.newTurn(f.state,input('refs'));const p=quiet();p.branches.default!.proposal.operations=[{type:'observe',text:'老梁抬起头。',audience:'all',refs:['hall'],reason:'日常接待表演'}];
  const ai=new ScriptAI((s,payload)=>{if(s.includes('独立 CoC 回合事务')){expect(payload.candidate.branches.default.proposal.operations[0].refs).toEqual(['radio-hall']);return {approved:true,issues:[]};}return p;});
  try{const r=await run(f,ai).run(f.state,f.pack,t);expect(r.state.facts[0].kind).toBe('improvisation');expect(r.state.facts[0].refs).toEqual(['radio-hall']);}finally{f.db.close();}
});

test('effects without a primary rule still journal raw dice and resume exactly after a storage interruption',async()=>{
  const f=fixture();f.store.create(f.state);const t=f.store.newTurn(f.state,input('only-effects'));const p=quiet();p.branches.default!.effects=[{tool:'sanity',when:'alive',args:{key:'effect-0',successLoss:'0',failureLoss:'1',ref:'radio-truth',exposure:'only-effects',reason:'现场发现引发SAN'}}];f.store.approvePlan(t,p,{});
  let interrupted:unknown;const save=f.store.receipt.bind(f.store);f.store.receipt=(id,key,tool,args,generate)=>save(id,key,tool,args,()=>{interrupted=generate();throw Error('interrupted effect storage');});
  try {const ai=new ScriptAI(()=>{throw Error('no model on replay');});await expect(run(f,ai).run(f.state,f.pack,t)).rejects.toThrow('interrupted');expect(f.db.query('SELECT * FROM keeper_random_draws WHERE turn_id=?').all(t.id)).toHaveLength(1);f.store.receipt=save;await run(f,ai).run(f.state,f.pack,t);expect(f.store.receipts(t.id)[0].result).toEqual((interrupted as any).result);}
  finally{f.db.close();}
});
test('an approved NPC continuation declares its real attack after a PC action, without taking the PC defense',async()=>{
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:10,dex:40,fighting:50,dodge:20,armor:0,damage:'1d3',damageBonus:'0',impale:false,attacks:1};f.state.combat={round:1,order:['pc:101','npc:liang'],index:0,remaining:1,skip:[],pending:null};f.store.create(f.state);const t=f.store.newTurn(f.state,input('combat-continuation','我等他先动手'));
  const p=quiet();p.rule={tool:'combat_act',args:{key:'rule',action:'wait',reason:'玩家选择等待'}};p.branches.default!.effects=[{tool:'combat_act',when:'npc_turn',args:{key:'effect-0',action:'attack',targetId:'pc:101',bonus:0,reason:'已获批的NPC轮次攻击'}}];
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:p);
  try{const result=await run(f,ai,()=>{throw Error('declaration needs no dice');}).run(f.state,f.pack,t);expect(result.state.combat?.pending?.targetUserId).toBe(101);expect(result.state.players[0].hp).toBe(f.state.players[0].hp);expect(ai.calls).toHaveLength(2);}finally{f.db.close();}
});
