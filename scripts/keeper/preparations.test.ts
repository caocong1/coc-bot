import { expect, test } from 'bun:test';
import { KeeperHarness } from '../../src/keeper/harness';
import { preparedState } from '../../src/keeper/reducer';
import { fixture, ScriptAI, input, proposal } from './fixtures';
import type { ToolReceipt } from '../../src/keeper/types';

const setup={key:'go-archive',operations:[{type:'move',users:[101],sceneId:'archive',reason:'玩家先前往档案室'},{type:'time',minutes:1,reason:'步行和找到报纸的位置'}]};
const check={key:'search',skill:'图书馆使用',difficulty:'regular',bonus:0,purpose:'匆忙查杂乱报纸中的确切日期',success:'找到目标日期',failure:'耗时十分钟仍未找到',pushFailure:'唯一原件撕毁',category:'skill'};
function response(system:string,p:any) {
  if(system.includes('独立的 CoC 主持验收者'))return {approved:true,issues:[],corrections:[]};
  if(system.includes('桌面的叙述者'))return {text:`查找受阻，你还没有找到目标日期。接受失败的代价是${p.receipts[0]?.fiction?.failure??'尚待决定'}。`};
  if(!p.receipts.some((r:ToolReceipt)=>r.tool==='prepare_action'))return {tool:'prepare_action',args:setup};
  if(!p.receipts.some((r:ToolReceipt)=>r.tool==='check'))return {tool:'check',args:check};
  return {tool:'propose',args:proposal([],p.receipts.map((r:ToolReceipt)=>r.id))};
}

test('Move then failed search commits the earlier preparation, without charging the unresolved failure cost or revealing the clue',async()=>{
  const f=fixture();f.store.create(f.state);let rolls=0;
  const ai=new ScriptAI(response),h=new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex',rng:()=>{rolls++;return 80;}});
  const turn=f.store.newTurn(f.state,input('move-search','我去档案室，匆忙查找旧报纸里的日期。'));
  const result=await h.run(f.state,f.pack,turn);
  expect(result.state.players[0].sceneId).toBe('archive');expect(result.state.players[1].sceneId).toBe('hall');
  expect(result.state.elapsedMinutes).toBe(1);expect(result.state.offers['101']).toBeDefined();expect(result.state.facts).toHaveLength(0);
  expect(result.state.offers['101'].riskReviewed).toBe(true);expect(result.draft.privateTexts[0].text).toContain('孤注一掷失败的风险：唯一原件撕毁');
  expect(result.draft.publicText).toBe('');expect(result.draft.privateTexts[0].text).toContain('耗时十分钟仍未找到');expect(result.draft.privateTexts[0].text).toContain('.trpg accept');
  expect(rolls).toBe(1);expect(f.store.receipts(turn.id).map(r=>r.tool)).toEqual(['prepare_action','check']);
  expect(f.store.state(f.state.id)?.players[0].sceneId).toBe('hall');f.db.close();
});

test('Review failure and retry retain both the pre-dice preparation and the original roll exactly once',async()=>{
  const f=fixture();f.store.create(f.state);let rolls=0;
  const failed=new ScriptAI((system,p)=>{if(system.includes('独立的 CoC 主持验收者')&&!['preparation','rule'].includes(p.phase))throw new Error('review offline');return response(system,p);});
  const turn=f.store.newTurn(f.state,input('retry-setup','我先去档案室，再匆忙查日期。'));
  await expect(new KeeperHarness(failed,f.store,{model:'swe',reviewModel:'codex',rng:()=>{rolls++;return 80;}}).run(f.state,f.pack,turn)).rejects.toThrow('review offline');
  const original=f.store.receipts(turn.id);
  const result=await new KeeperHarness(new ScriptAI(response),f.store,{model:'swe',reviewModel:'codex',rng:()=>{throw new Error('must not reroll');}}).run(f.state,f.pack,turn);
  expect(result.state.players[0].sceneId).toBe('archive');expect(result.state.elapsedMinutes).toBe(1);expect(rolls).toBe(1);
  expect(f.store.receipts(turn.id)).toEqual(original);expect(result.state.offers['101'].roll).toBe(80);f.db.close();
});

test('Seeing a failed die cannot be followed by a new preparation receipt',async()=>{
  const f=fixture();f.store.create(f.state);
  const ai=new ScriptAI((system,p)=>{
    if(system.includes('独立的 CoC 主持验收者'))return {approved:true,issues:[]};
    if(system.includes('桌面的叙述者'))return {text:'这次查找受阻。'};
    if(!p.receipts.length)return {tool:'prepare_action',args:{key:'initial-plan',operations:[]}};
    if(!p.receipts.some((r:ToolReceipt)=>r.tool==='check'))return {tool:'check',args:{...check,skill:'侦查'}};
    if(!p.trace.some((t:any)=>t.result?.error))return {tool:'prepare_action',args:setup};
    expect(p.trace.at(-1).result.error).toContain('已经看过本轮骰子');
    return {tool:'propose',args:proposal([],p.receipts.map((r:ToolReceipt)=>r.id))};
  });
  const turn=f.store.newTurn(f.state,input('late-setup','我先侦查门厅。'));
  const result=await new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex',rng:()=>80}).run(f.state,f.pack,turn);
  expect(result.state.players[0].sceneId).toBe('hall');expect(result.state.elapsedMinutes).toBe(0);expect(f.store.receipts(turn.id)).toHaveLength(2);f.db.close();
});

test('Preparation receipts cannot move another PC or contain an investigative disclosure',()=>{
  const f=fixture(),i=input();
  const receipt:ToolReceipt={id:'p',key:'p',tool:'prepare_action',args:{},result:{userId:101,text:'',preparations:[{type:'move',users:[102],sceneId:'archive',reason:'代走'}]}};
  expect(()=>preparedState(f.state,f.pack,i,[receipt])).toThrow('当前PC');
  receipt.result.preparations=[{type:'reveal',clueId:'clue-liang',audience:'all',method:'cheat',reason:'cheat'}] as any;
  expect(()=>preparedState(f.state,f.pack,i,[receipt])).toThrow('准备只允许');f.db.close();
});

test('Accepting a private failure does not auto-publish locked model prose or internal settlement notes',async()=>{
  const f=fixture();f.state.players[0].sceneId='archive';
  f.state.offers['101']={receiptId:'prior',skill:'图书馆使用',target:40,difficulty:'regular',bonus:0,roll:80,purpose:'查报纸',success:'找到日期',failure:'耗时十分钟未找到；私人金丝雀和后台结算说明',pushFailure:'原件损坏'};
  f.store.create(f.state);
  const ai=new ScriptAI((system,p)=>{
    if(system.includes('独立的 CoC 主持验收者'))return {approved:true,issues:[]};
    if(system.includes('桌面的叙述者')) {
      expect(p.audience).toBe(101);expect(p.receipts[0].fiction.failure).toContain('私人金丝雀');
      expect(p.receipts[0].text).not.toContain('私人金丝雀');return {text:'你花了十分钟，仍没有找到对应日期。'};
    }
    return {tool:'propose',args:proposal([{type:'time',minutes:10,reason:'玩家已经接受的实际查找代价'}],p.receipts.map((r:ToolReceipt)=>r.id))};
  });
  const turn=f.store.newTurn(f.state,input('private-accept','我接受失败。','accept'));
  const result=await new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex'}).run(f.state,f.pack,turn);
  expect(result.state.elapsedMinutes).toBe(10);expect(result.state.offers['101']).toBeUndefined();
  expect(result.draft.publicText).toBe('');expect(result.draft.privateTexts[0].text).not.toContain('私人金丝雀');
  expect(f.store.receipts(turn.id)[0].result.text).toContain('私人金丝雀');f.db.close();
});

test('A missing preparation is corrected before the first die is consumed',async()=>{
  const f=fixture();f.store.create(f.state);let rolls=0;
  const ai=new ScriptAI((system,p)=>{
    if(system.includes('独立的 CoC 主持验收者'))return {approved:true,issues:[]};
    if(system.includes('桌面的叙述者'))return {text:'这次尝试受阻，仍由你选择是否接受后果。'};
    if(!p.receipts.length&&!p.trace.length)return {tool:'check',args:check};
    if(!p.receipts.length) {
      expect(rolls).toBe(0);expect(p.trace.at(-1).result.error).toContain('尚未掷骰');
      return {tool:'prepare_action',args:{key:'confirm-plan',operations:[]}};
    }
    if(!p.receipts.some((r:ToolReceipt)=>r.tool==='check'))return {tool:'check',args:check};
    return {tool:'propose',args:proposal([],p.receipts.map((r:ToolReceipt)=>r.id))};
  });
  const turn=f.store.newTurn(f.state,input('confirm-before-roll','我匆忙查找资料。'));
  const result=await new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex',rng:()=>{rolls++;return 80;}}).run(f.state,f.pack,turn);
  expect(rolls).toBe(1);expect(result.state.offers['101'].roll).toBe(80);expect(f.store.receipts(turn.id)).toHaveLength(2);f.db.close();
});

test('An independent pre-dice review rejects conditional failure time without locking an invalid preparation',async()=>{
  const f=fixture();f.store.create(f.state);let rolls=0,preflights=0;
  const ai=new ScriptAI((system,p)=>{
    if(p.phase==='preparation') {
      preflights++;expect(rolls).toBe(0);expect(f.store.receipts('preflight-cost')).toHaveLength(0);
      return preflights===1?{approved:false,issues:['十分钟是失败代价，不得列为准备']}:{approved:true,issues:[]};
    }
    if(system.includes('独立的 CoC 主持验收者'))return {approved:true,issues:[]};
    if(system.includes('桌面的叙述者'))return {text:'你到了档案室，匆忙查找受阻，失败代价尚待你选择。'};
    if(!p.receipts.length)return {tool:'prepare_action',args:{...setup,operations:[setup.operations[0],{...setup.operations[1],minutes:p.trace.length?1:10}]}};
    if(!p.receipts.some((r:ToolReceipt)=>r.tool==='check'))return {tool:'check',args:check};
    return {tool:'propose',args:proposal([],p.receipts.map((r:ToolReceipt)=>r.id))};
  });
  const turn=f.store.newTurn(f.state,input('preflight-cost','我先去档案室，再匆忙查日期。'));
  const result=await new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex',rng:()=>{rolls++;return 80;}}).run(f.state,f.pack,turn);
  expect(preflights).toBe(2);expect(rolls).toBe(1);expect(result.state.elapsedMinutes).toBe(1);expect(result.state.clocks.flood).toBe(0);f.db.close();
});

test('Wrong rule consequences can be corrected before RNG and before their arguments become immutable',async()=>{
  const f=fixture();f.store.create(f.state);let rolls=0,ruleReviews=0;
  const ai=new ScriptAI((system,p)=>{
    if(p.phase==='rule') {
      ruleReviews++;expect(rolls).toBe(0);expect(f.store.receipts('preflight-risks')).toHaveLength(1);
      return ruleReviews===1?{approved:false,issues:['普通失败必须十分钟；孤注一掷失败是撕裂唯一原件，不得追加罚时']}:{approved:true,issues:[]};
    }
    if(system.includes('独立的 CoC 主持验收者'))return {approved:true,issues:[]};
    if(system.includes('桌面的叙述者'))return {text:'查找受阻，若接受失败会花十分钟仍未找到；孤注一掷失败可能撕毁唯一原件。'};
    if(!p.receipts.length)return {tool:'prepare_action',args:setup};
    if(!p.receipts.some((r:ToolReceipt)=>r.tool==='check'))return {tool:'check',args:p.trace.some((e:any)=>e.result?.error)?check:{...check,failure:'只是没找到',pushFailure:'撕坏剪报并再花时间'}};
    return {tool:'propose',args:proposal([],p.receipts.map((r:ToolReceipt)=>r.id))};
  });
  const turn=f.store.newTurn(f.state,input('preflight-risks','我先到档案室，赶时间查日期。'));
  const result=await new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex',rng:()=>{rolls++;return 80;}}).run(f.state,f.pack,turn);
  expect(ruleReviews).toBe(2);expect(rolls).toBe(1);expect(result.state.offers['101'].failure).toBe(check.failure);f.db.close();
});
