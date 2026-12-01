import { expect, test } from 'bun:test';
import { KeeperHarness } from '../../src/keeper/harness';
import { fixture, ScriptAI, input, proposal } from './fixtures';
import { parseTurnPlan,transactionRuleTools,type TurnPlan } from '../../src/keeper/transaction';
import { KEEPER_TOOLS } from '../../src/keeper/harness';
import {transactionObject} from '../../src/keeper/validation';
import {applyReceipt} from '../../src/keeper/rules';
import{parseProposal,reduceTurn,visibleView}from'../../src/keeper/reducer';
import type{KeeperOperation}from'../../src/keeper/types';

function quiet():TurnPlan {return {preparations:[],rule:null,branches:{default:{proposal:proposal(),draft:{publicText:'老梁耐心听完，等你继续说。',privateTexts:[]}}}};}

test('a misplaced effect is rejected with its exact path, then repaired and independently reviewed before any receipt exists',async()=>{
 const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input('misplaced-effect','我触碰了带电外壳。'));let authors=0,reviews=0;
 const effect={tool:'harm' as const,args:{key:'effect-0',formula:'1',ignoreArmor:false,ref:'radio-hall',reason:'原创测试的一次已触发伤害，语义由独立审查负责'},targetId:101,when:'always' as const};
 const model=new ScriptAI((s,p)=>{expect(f.store.receipts(turn.id)).toHaveLength(0);if(s.includes('独立 CoC 回合事务')){reviews++;expect(p.candidate.branches.default.effects).toEqual([effect]);return{approved:true,issues:[]};}authors++;const plan=quiet();plan.branches.default!.draft.publicText='手指触到外壳的瞬间，电流刺进掌心。';if(authors===1)(plan.branches.default!.proposal as any).effects=[effect];else{expect(p.repairs[0].error).toContain('branches.default.proposal.effects');expect(p.repairs[0].error).toContain('branches.default.effects');plan.branches.default!.effects=[effect];}return plan;});
 try{const r=await harness(f,model,()=>{throw Error('constant harm needs no invented die');}).run(f.state,f.pack,turn);expect(authors).toBe(2);expect(reviews).toBe(1);expect(r.state.players[0].hp).toBe(f.state.players[0].hp-1);expect(f.store.receipts(turn.id)).toHaveLength(1);expect(f.store.receipts(turn.id)[0].tool).toBe('harm');const again=await harness(f,model,()=>{throw Error('do not replay');}).run(f.state,f.pack,turn);expect(again.state).toEqual(r.state);expect(model.calls).toHaveLength(3);
 }finally{f.db.close();}
});

function media(){const f=fixture();f.pack=structuredClone(f.pack);f.pack.sources.push({id:'public-press',document:'原创测试公开报道',text:'报纸报道陨石击中街角；另一篇文章尚未阅读。'});f.pack.clues.push({id:'news-composite',sceneId:'archive',text:'陨石击中街角；UNREAD-ARTICLE-CANARY',meaning:'尚须调查的联系',revelationId:null,methods:['读取报纸'],requiresCheck:false,refs:['public-press']});return f;}
const mediaRead:Extract<KeeperOperation,{type:'read_clue'}>={type:'read_clue',clueId:'news-composite',channel:'public-media',text:'你读到公开报道：陨石击中街角。',refs:['public-press'],method:'本人用手机查一篇公开地方报道',reason:'该篇是已公开的新闻，未点开另一篇'};
test('partial media: reading from another scene preserves the excerpt, privacy and original composite clue',async()=>{
 const f=media();try{f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);const t=f.store.newTurn(f.state,input('remote-news','我独自用手机查那篇新闻。'));
 const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:{preparations:[],rule:null,branches:{default:{proposal:proposal([mediaRead]),draft:{publicText:'',privateTexts:[{userId:101,fromObservation:0}]}}}});
 const h=harness(f,ai,()=>{throw Error('ordinary public reading is not a roll');}),r=await h.run(f.state,f.pack,t);expect(ai.calls).toHaveLength(2);expect(r.state.players).toEqual(f.state.players);expect(r.state.facts).toHaveLength(1);expect(r.state.facts[0]).toMatchObject({clueId:'news-composite',partial:true,audience:[101],text:mediaRead.text,kind:'observation'});expect(r.state.facts[0].id).not.toBe('news-composite');
 expect(JSON.stringify(visibleView(r.state,f.pack,101))).not.toContain('UNREAD-ARTICLE-CANARY');expect(visibleView(r.state,f.pack,102).facts).toHaveLength(0);expect(r.draft.publicText).toBe('');expect(r.draft.privateTexts[0].text).toBe(mediaRead.text);
 const again=await h.run(f.state,f.pack,t);expect(again.state).toEqual(r.state);expect(ai.calls).toHaveLength(2);
 const shared=reduceTurn(r.state,f.pack,input('show-screen','我把刚读到的一段给同伴看。'),proposal([{type:'share',factId:r.state.facts[0].id,users:[102],reason:'本人当面展示刚读到的内容'}]),[]);expect(visibleView(shared,f.pack,102).facts[0].text).toBe(mediaRead.text);expect(shared.facts.some(x=>x.id==='news-composite')).toBe(false);
 }finally{f.db.close();}
});
test('partial media: invalid channels, injected recipients, unrelated sources and lost carriers do not bypass boundaries',()=>{
 for(const mode of ['channel','recipient','refs','lost','check']){const f=media();try{
 const op:any={...mediaRead};if(mode==='channel')op.channel='private-file';if(mode==='recipient')op.audience='all';if(mode==='refs')op.refs=['radio-truth'];if(mode==='lost')f.state.clueStatus={'news-composite':'destroyed'};if(mode==='check')f.pack.clues.at(-1)!.requiresCheck=true;
 const before=structuredClone(f.state);expect(()=>reduceTurn(f.state,f.pack,input(),parseProposal(proposal([op]),f.state),[])).toThrow();expect(f.state).toEqual(before);
 }finally{f.db.close();}}
});
test('complete public reading: only explicit full original content can become the canonical clue, still private to the reader',()=>{
 const f=media();try{const p=proposal([{...mediaRead,complete:true}]);expect(()=>reduceTurn(f.state,f.pack,input('partial-as-full'),p,[])).toThrow('完整读取');
 const full=reduceTurn(f.state,f.pack,input('full-public-reading'),proposal([{...mediaRead,text:f.pack.clues.at(-1)!.text,complete:true}]),[]);expect(full.facts[0].id).toBe('news-composite');expect(full.facts[0].kind).toBe('clue');expect(visibleView(full,f.pack,102).facts).toHaveLength(0);expect(full.players).toEqual(f.state.players);
 }finally{f.db.close();}
});
test('partial media: the original successful check is still required and a failed search gives no excerpt',async()=>{
 for(const roll of [20,80]){const f=media();try{f.pack.clues.at(-1)!.requiresCheck=true;f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);
 const success={proposal:proposal([{...mediaRead,checkId:'search'}]),draft:{publicText:'',privateTexts:[{userId:101,fromObservation:0}]}},failure={proposal:proposal(),draft:{publicText:'',privateTexts:[{userId:101,text:'这次没有找到报道。'}]}};
 const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:{preparations:[],rule:{tool:'check',args:{key:'search',skill:'侦查',difficulty:'regular',bonus:0,purpose:'从公开新闻中找这篇',success:'找到该篇',failure:'查找无果',pushFailure:'更长查找仍无果',category:'skill'}},branches:{success,failure}});
 const r=await harness(f,ai,()=>roll).run(f.state,f.pack,f.store.newTurn(f.state,input('checked-media')));if(roll===20)expect(r.state.facts[0].partial).toBe(true);else{expect(r.state.facts).toHaveLength(0);expect(r.state.offers['101'].subjectClueIds).toContain('news-composite');}
 }finally{f.db.close();}}
});
test('partial media: independent rejection cannot leak an invented public excerpt or promote it to the canonical clue',async()=>{
 const f=media();try{f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:false,issues:['原件不支持这段文字已经公开']}:{preparations:[],rule:null,branches:{default:{proposal:proposal([{...mediaRead,text:'无依据的秘密答案。'}]),draft:{publicText:'',privateTexts:[{userId:101,text:'无依据的秘密答案。'}]}}}});
 await expect(harness(f,ai,()=>{throw Error('no dice');}).run(f.state,f.pack,f.store.newTurn(f.state,input('bad-public-claim')))).rejects.toThrow('未掷骰');expect(f.store.state(f.state.id)!.facts).toHaveLength(0);
 }finally{f.db.close();}
});

test('transaction: author and reviewer see the same exhausted chase allowance; a clarification spends no time, AP or dice',async()=>{
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.chases=[{id:'road',name:'小路',length:10,escapeAt:[],obstacles:[],refs:[f.pack.sources[0].id]}];
  f.state.scenarioId=f.store.putPack(f.pack);f.state.chase={routeId:'road',round:4,roundSeconds:6,order:['pc:101','pc:102'],index:0,barrierHp:{},participants:[
    {id:'pc:101',side:'fleeing',mov:8,dex:50,position:3,actions:2,remaining:1,delay:0,attacks:1,status:'active'},
    {id:'pc:102',side:'fleeing',mov:7,dex:45,position:3,actions:1,remaining:1,delay:0,attacks:0,status:'active'}]};
  f.store.create(f.state);const t=f.store.newTurn(f.state,input('unavailable-escape','我想掰开咬住我的嘴。'));
  const ai=new ScriptAI((s,p)=>{const budget=(s.includes('独立 CoC 回合事务')?p.before:p.state).chaseActionBudget;
    expect(budget.round).toBe(4);expect(budget.attackActions).toContain('escape_bite');expect(budget.participants[0]).toMatchObject({remainingActions:1,attackAllowance:{used:1,limit:1,remaining:0}});
    return s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:{preparations:[],rule:null,branches:{default:{proposal:proposal(),draft:{publicText:'本轮攻击次数已用完，挣脱也占用这个次数。这次动作尚未执行。',privateTexts:[]}}}};
  });
  try{const r=await harness(f,ai,()=>{throw Error('unavailable action must not draw');}).run(f.state,f.pack,t);
    expect(ai.calls).toHaveLength(2);expect(r.state.chase).toEqual(f.state.chase);expect(r.state.players).toEqual(f.state.players);expect(r.state.elapsedMinutes).toBe(f.state.elapsedMinutes);expect(f.store.receipts(t.id)).toHaveLength(0);expect(r.draft.publicText).toContain('尚未执行');
  }finally{f.db.close();}
});

test('transaction JSON: only redundant final closings are recovered, preserving all fields and quoted braces',()=>{
  const value={text:'引号"、花括号}与换行\n都保留',nested:{values:['}',{x:1}]}};
  for(const extra of ['', '}','}}']){const result=transactionObject(JSON.stringify(value)+extra);expect(result.value).toEqual(value);expect(result.removedClosings).toBe(extra.length);}
  for(const raw of [JSON.stringify(value)+'}}}',JSON.stringify(value)+' [SHOW_IMAGE:x]',JSON.stringify(value)+'{}','[{}]}','before '+JSON.stringify(value),'{"text":"unterminated}'])expect(()=>transactionObject(raw)).toThrow();
  const f=fixture();try{const obj=transactionObject(JSON.stringify({...quiet(),unauthorized:{tool:'shell'}})+'}').value;expect(obj.unauthorized).toEqual({tool:'shell'});expect(()=>parseTurnPlan(obj,f.state,input(),KEEPER_TOOLS)).toThrow();}finally{f.db.close();}
});

test('transaction JSON: a recovered author envelope still receives full independent review and no automatic dice',async()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input('envelope'));
  const ai=new ScriptAI((s,p)=>{if(s.includes('独立 CoC 回合事务')){expect(p.candidate.branches.default.draft.publicText).toContain('耐心');return{approved:true,issues:[]};}return JSON.stringify(quiet())+'}';});
  try{const r=await harness(f,ai,()=>{throw Error('must not roll');}).run(f.state,f.pack,turn);expect(ai.calls).toHaveLength(2);const trace=JSON.parse(f.db.query<{trace_json:string},[string]>('SELECT trace_json FROM keeper_turns WHERE id=?').get(turn.id)!.trace_json);expect(trace.some((t:any)=>t.phase==='transaction-json-normalized'&&t.removedClosings===1)).toBe(true);expect(r.draft.publicText).toContain('耐心');expect(f.store.receipts(turn.id)).toHaveLength(0);}finally{f.db.close();}
});

test('transaction provenance: historical damage is read-only context and host-audited without replaying damage or asking authors to attach old receipts',async()=>{
  const f=fixture();f.store.create(f.state);const old=f.store.newTurn(f.state,input('old-damage'));
  const receipt=f.store.receipt(old.id,'rule','harm',{key:'rule'},()=>({id:`${old.id}:rule`,key:'rule',tool:'harm',args:{key:'rule'},result:{userId:101,text:'已结算三点伤害',hpLoss:3}}));
  const damaged=structuredClone(f.state);applyReceipt(damaged,receipt);f.store.commit(old,damaged,{publicText:'已结算三点伤害。',privateTexts:[]},{});const state=f.store.state(f.state.id)!,turn=f.store.newTurn(state,input('hp-question','刚才的三点伤害已经扣过了吗？'));
  const ai=new ScriptAI((s,p)=>{expect(p.receiptOwnership.candidateUsedReceiptIds).toBe('must-stay-empty');if(s.includes('独立 CoC 回合事务')){expect(p.recentMechanics.map((r:any)=>r.receipt.id)).toContain(receipt.id);expect(p.candidate.branches.default.proposal.usedReceiptIds).toEqual([]);return{approved:true,issues:[]};}const plan=quiet();plan.branches.default!.draft.publicText='当前8点体力已经包含刚才3点伤害，不再扣一次。';return plan;});
  try{const r=await harness(f,ai,()=>{throw Error('no new die');}).run(state,f.pack,turn);expect(r.state.players[0].hp).toBe(8);expect(r.state.elapsedMinutes).toBe(state.elapsedMinutes);expect(f.store.receipts(turn.id)).toHaveLength(0);expect((r.audit as any).mechanicalContext).toEqual({baseVersion:state.version,historicalReceiptIds:[receipt.id]});}finally{f.db.close();}
});

test('transaction tool context follows mechanical state without removing ordinary story operations',()=>{
  const f=fixture();try{
    const idle=transactionRuleTools(KEEPER_TOOLS,f.state);expect(idle.combat_start).toBeDefined();expect(idle.chase_start).toBeDefined();expect(idle.combat_defend).toBeUndefined();expect(idle.chase_round).toBeUndefined();expect(idle.resolve_failure).toBeUndefined();
    expect(transactionRuleTools(KEEPER_TOOLS,f.state,input('opening','','opening'))).toEqual({});
    f.state.combat={round:1,order:['pc:101','npc:liang'],index:0,remaining:1,skip:[],pending:null};
    const fight=transactionRuleTools(KEEPER_TOOLS,f.state);expect(fight.combat_task).toBeDefined();expect(fight.check).toBeDefined();expect(fight.chase_start).toBeUndefined();expect(fight.medical_round).toBeUndefined();expect(fight.harm).toBeUndefined();
    f.state.combat=null;f.state.chase={routeId:'test',round:1,order:[],index:0,participants:[],barrierHp:{}};
    const chase=transactionRuleTools(KEEPER_TOOLS,f.state);expect(chase.chase_defend).toBeDefined();expect(chase.combat_act).toBeUndefined();expect(chase.check).toBeUndefined();expect(chase.medical_treat).toBeDefined();
  }finally{f.db.close();}
});

test('transaction wire can reuse a scoped observation without repeating narration or widening its audience',()=>{
  const f=fixture();try{const plan={preparations:[],rule:null,branches:{default:{proposal:proposal([{type:'observe',text:'灯光落在摊开的纸页上。',audience:[101],refs:[],reason:'本人现场所见'}]),draft:{publicText:'',privateTexts:[{userId:101,fromObservation:0}]}}}};
    expect(parseTurnPlan(plan,f.state,input(),KEEPER_TOOLS).branches.default?.draft.privateTexts[0].text).toBe('灯光落在摊开的纸页上。');
    expect(()=>parseTurnPlan({...plan,branches:{default:{...plan.branches.default,draft:{publicFromObservation:0,privateTexts:[]}}}},f.state,input(),KEEPER_TOOLS)).toThrow('私人权限');
    expect(()=>parseTurnPlan({...plan,branches:{default:{...plan.branches.default,draft:{publicText:'',privateTexts:[{userId:102,fromObservation:0}]}}}},f.state,input(),KEEPER_TOOLS)).toThrow('私人权限');
  }finally{f.db.close();}
});
function search():TurnPlan {
  const branch=(text:string)=>({proposal:proposal(),draft:{publicText:'',privateTexts:[{userId:101,text}]}});
  return {preparations:[{type:'move',users:[101],sceneId:'archive',reason:'玩家独自去档案室'}],rule:{tool:'check',args:{key:'rule',skill:'图书馆使用',difficulty:'regular',bonus:0,purpose:'匆忙找事故日期',success:'找到日期',failure:'耗时十分钟仍没找到',pushFailure:'唯一原件损毁',category:'skill'}},branches:{success:branch('你找到了记有日期的报纸。'),failure:branch('眼下还没找到目标日期。')}};
}
const harness=(f:ReturnType<typeof fixture>,ai:ScriptAI,rng?:()=>number)=>new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex',protocol:'transaction',rng});

test('transaction: ordinary RP uses exactly one author and one independent review, no dice',async()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input());
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:quiet());
  try {
    const r=await harness(f,ai,()=>{throw Error('must not roll');}).run(f.state,f.pack,turn);
     expect(ai.calls).toHaveLength(2);expect(ai.calls[1].model).toBe('codex');expect(r.draft.publicText).toContain('听完');expect(f.store.approvedPlan(turn.id)).not.toBeNull();expect(f.store.receipts(turn.id)).toHaveLength(0);
     const context=ai.calls[0].payload.scenario;expect(context.sourceDirectory.map((s:any)=>s.id)).toEqual(f.pack.sources.map(s=>s.id));expect(context.truths).toEqual(f.pack.truths);expect(context.scenes.find((s:any)=>s.id==='archive').keeperNotes).toBeUndefined();expect(context.scenes.find((s:any)=>s.id==='hall').keeperNotes).toBe(f.pack.scenes.find(s=>s.id==='hall')!.keeperNotes);
     expect(ai.calls[0].payload.sources).toBeUndefined();expect(ai.calls[1].payload.sources).toEqual(f.pack.sources);
  } finally {f.db.close();}
});

test('transaction: failed search retains preparation, private dice and risks; retry has no model or reroll',async()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input('t-search','我独自去档案室匆忙找日期。'));let rolls=0;
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:search());
  try {
    const h=harness(f,ai,()=>{rolls++;return 80;});const r=await h.run(f.state,f.pack,turn);
    expect(rolls).toBe(1);expect(r.state.players[0].sceneId).toBe('archive');expect(r.state.elapsedMinutes).toBe(0);expect(r.state.offers['101'].riskReviewed).toBe(true);expect(r.draft.publicText).toBe('');expect(r.draft.privateTexts[0].text).toContain('80/40');expect(r.draft.privateTexts[0].text).toContain('唯一原件损毁');
    expect(ai.calls[1].payload.ruleContracts).toEqual({check:KEEPER_TOOLS.check});expect(ai.calls[1].payload.operationContract).toBe(KEEPER_TOOLS.propose);expect(ai.calls[0].payload.effectTools.combat_act).toBe(KEEPER_TOOLS.combat_act);
    const again=await h.run(f.state,f.pack,turn);expect(rolls).toBe(1);expect(ai.calls).toHaveLength(2);expect(again.draft).toEqual(r.draft);expect(again.state).toEqual(r.state);
  } finally {f.db.close();}
});

test('a speaker can leave while listeners stay put; each hearing observation uses its recipients scene',async()=>{
  const f=fixture();f.store.create(f.state);const p:TurnPlan={preparations:[],rule:null,branches:{default:{proposal:proposal([{type:'move',users:[102],sceneId:'archive',reason:'本人退到相邻门外'},{type:'observe',sceneId:'hall',audience:[101],text:'你听见门外同伴招呼你先出来。',refs:[],reason:'本例门仍打开，站在门口说话可闻'},{type:'observe',sceneId:'archive',audience:[102],text:'你已经退出，门内的同伴没有跟着移动。',refs:[],reason:'本人实际位置'}]),draft:{publicText:'',privateTexts:[{userId:101,fromObservation:1},{userId:102,fromObservation:2}]}}}} as unknown as TurnPlan;
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:p);
  try{const r=await harness(f,ai).run(f.state,f.pack,f.store.newTurn(f.state,input('door-speech','我退到门外，向仍在门内的同伴说先出来。','action',102)));expect(r.state.players.find(p=>p.userId===101)?.sceneId).toBe('hall');expect(r.state.players.find(p=>p.userId===102)?.sceneId).toBe('archive');expect(r.draft.privateTexts.find(t=>t.userId===101)?.text).toContain('招呼');expect(r.draft.publicText).toBe('');expect(ai.calls).toHaveLength(2);}finally{f.db.close();}
});

test('transaction: a committed raw source read is reused next turn, stays original, and never crosses campaigns',async()=>{
  const f=fixture();f.store.create(f.state);const source=f.pack.sources[0];let authors=0;
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:++authors===1?{read:{sources:[source.id]}}:quiet());
  try{
    const first=f.store.newTurn(f.state,input('source-first'));const result=await harness(f,ai).run(f.state,f.pack,first);f.store.commit(first,result.state,result.draft,result.audit);expect(ai.calls).toHaveLength(3);
    const next=f.store.state(f.state.id)!,secondAI=new ScriptAI((s,payload)=>{if(s.includes('独立 CoC 回合事务'))return {approved:true,issues:[]};expect(payload.sources).toEqual([source]);return quiet();});
    await harness(f,secondAI).run(next,f.pack,f.store.newTurn(next,input('source-next')));expect(secondAI.calls).toHaveLength(2);
    const other={...structuredClone(f.state),id:'other-campaign',groupId:f.state.groupId+1};f.store.create(other);
    const isolated=new ScriptAI((s,payload)=>{if(s.includes('独立 CoC 回合事务'))return {approved:true,issues:[]};expect(payload.sources).toBeUndefined();return quiet();});
    await harness(f,isolated).run(other,f.pack,f.store.newTurn(other,input('source-isolated')));expect(f.store.recentSourceReads(other.id)).toEqual([]);
  }finally{f.db.close();}
});

test('transaction: rejection never consumes entropy or locks a bad preparation or risk',async()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input('bad-prep'));let rolls=0,reviews=0;
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:false,issues:[`失败罚时被提前收费${++reviews}`]}:search());
  try {
    await expect(harness(f,ai,()=>{rolls++;return 80;}).run(f.state,f.pack,turn)).rejects.toThrow('未掷骰');expect(rolls).toBe(0);expect(f.store.receipts(turn.id)).toHaveLength(0);expect(f.store.approvedPlan(turn.id)).toBeNull();expect(f.store.state(f.state.id)?.version).toBe(0);
  } finally {f.db.close();}
});

test('transaction: illegal failure branch is rejected before review and RNG, not just the selected success branch',async()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input());let rolls=0;
  const p=search();p.branches.failure!.proposal.operations=[{type:'time',minutes:10,reason:'提前扣失败罚时'}];
  const ai=new ScriptAI(()=>p);
  try {await expect(harness(f,ai,()=>{rolls++;return 1;}).run(f.state,f.pack,turn)).rejects.toThrow('未掷骰');expect(rolls).toBe(0);expect(ai.calls.every(c=>c.model==='swe')).toBe(true);expect(f.store.approvedPlan(turn.id)).toBeNull();}finally{f.db.close();}
});

test('transaction: reviewed explicit acceptance charges promised time, not a new search',async()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input('search'));
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:search());
  try {
    const r=await harness(f,ai,()=>80).run(f.state,f.pack,turn);f.store.commit(turn,r.state,r.draft,r.audit);const state=f.store.state(f.state.id)!;
    const t=f.store.newTurn(state,input('accept','我接受失败。','accept'));
    const p:TurnPlan={preparations:[],rule:{tool:'resolve_failure',args:{key:'rule',choice:'accept'}},branches:{failure:{proposal:proposal([{type:'time',minutes:10,reason:'兑现原offer约定的耗时'}]),draft:{publicText:'',privateTexts:[{userId:101,text:'翻找了十分钟，仍未找到日期。'}]}}}};
    const accepted=await harness(f,new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:p),()=>{throw Error('no new dice');}).run(state,f.pack,t);
    expect(accepted.state.elapsedMinutes).toBe(10);expect(accepted.state.clocks.flood).toBe(1);expect(accepted.state.offers).toEqual({});expect(accepted.draft.publicText).toBe('');expect(accepted.state.facts).toHaveLength(0);
  }finally{f.db.close();}
});

test('transaction: paused world during approval cannot lock plan or draw dice',async()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input());let rolls=0;
  const ai=new ScriptAI(s=>{if(s.includes('独立 CoC 回合事务')){f.db.run("UPDATE keeper_sessions SET state_json=json_set(state_json,'$.status','paused') WHERE id=?",[f.state.id]);return {approved:true,issues:[]};}return search();});
  try{await expect(harness(f,ai,()=>{rolls++;return 80;}).run(f.state,f.pack,turn)).rejects.toThrow('世界状态已改变');expect(rolls).toBe(0);expect(f.store.approvedPlan(turn.id)).toBeNull();}finally{f.db.close();}
});

test('transaction: recipient identity and transport controls are checked before approval',async()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input());const p=quiet();p.branches.default!.draft.publicText='[CQ:at,qq=all]';
  try{await expect(harness(f,new ScriptAI(()=>p)).run(f.state,f.pack,turn)).rejects.toThrow('未掷骰');expect(f.store.receipts(turn.id)).toHaveLength(0);}finally{f.db.close();}
});

test('transaction: cryptographic per-turn stream survives an exception before receipt commit',()=>{
  const f=fixture();f.store.create(f.state);const turn=f.store.newTurn(f.state,input());
  try {
    const first=f.store.turnRandom(turn.id);const values=[first(1,100),first(0,9),first(1,3)];
    expect(()=>f.store.receipt(turn.id,'broken','harm',{},()=>{throw Error('after a partial draw');})).toThrow();
    const restarted=f.store.turnRandom(turn.id);expect([restarted(1,100),restarted(0,9),restarted(1,3)]).toEqual(values);
    expect(f.store.receipts(turn.id)).toHaveLength(0);
  }finally{f.db.close();}
});
test('quality budget: necessary source reads do not consume the independent candidate revision budget',async()=>{
  const f=fixture();f.store.create(f.state);let reads=0,drafts=0,reviews=0;
  const ai=new ScriptAI((system,payload)=>{
    if(system.includes('独立 CoC 回合事务')){reviews++;return reviews<5?{approved:false,issues:['候选还需依原文完善，不能为了时间跳过修订']}:{approved:true,issues:[]};}
    expect(payload.readBudget.maximum).toBe(6);
    if(reads<4){const scene=f.pack.scenes[reads%f.pack.scenes.length]!.id;reads++;return {read:{scenes:[scene]}};}
    expect(payload.candidateBudget.remaining).toBe(5-drafts);drafts++;
    return {preparations:[],rule:null,branches:{default:{proposal:proposal(),draft:{publicText:'守夜员站在门厅里。',privateTexts:[]}}}};
  });
  try{const r=await harness(f,ai).run(f.state,f.pack,f.store.newTurn(f.state,input('quality-read')));expect(reads).toBe(4);expect(drafts).toBe(5);expect(reviews).toBe(5);expect((r.audit as any).reads).toBe(4);expect((r.audit as any).attempts).toBe(5);expect(ai.calls).toHaveLength(14);}
  finally{f.db.close();}
});
