import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { resolve } from 'path';
import { KeeperRuleLibrary } from '../../src/keeper/RuleLibrary';
import { fixture, input, proposal, ScriptAI } from './fixtures';
import { KeeperHarness } from '../../src/keeper/harness';

test('lexical rules work without a vector index and cannot search scenario secrets',()=>{
  mkdirSync('tmp',{recursive:true});const root=mkdtempSync(resolve('tmp/keeper-rule-test-'));mkdirSync(resolve(root,'chunks'));
  try {
    const rule=resolve(root,'chunks/rule.json'),secret=resolve(root,'chunks/secret.json');
    writeFileSync(rule,JSON.stringify([{id:'ghoul',pageNumber:274,content:'食尸鬼。理智丧失：直视食尸鬼丧失0/1D6点理智。'},{id:'chase',pageNumber:118,content:'汽车驾驶进行速度检定，失败MOV减1。'}]));writeFileSync(secret,JSON.stringify([{id:'secret',content:'食尸鬼真相：凶手是管家，钥匙在床下。'}]));
    writeFileSync(resolve(root,'manifest.json'),JSON.stringify({files:[{sourceRelativePath:'[规则书]测试.pdf',chunkPath:rule},{sourceRelativePath:'秘密剧本.pdf',chunkPath:secret}]}));
    const result=new KeeperRuleLibrary(root).retrieve('食尸鬼 理智丧失');expect(result[0].text).toContain('0/1D6');expect(result[0].document).toContain('274');expect(result.some(r=>r.text.includes('管家'))).toBe(false);expect(new KeeperRuleLibrary(root).retrieve('不存在的英文 qwerty')).toEqual([]);
  }finally{rmSync(root,{recursive:true});}
});
test('manifest cannot turn a path outside the rule chunks directory into rule evidence',()=>{
  const root=mkdtempSync(resolve('tmp/keeper-rule-test-'));mkdirSync(resolve(root,'chunks'));writeFileSync(resolve(root,'outside.json'),'[]');writeFileSync(resolve(root,'manifest.json'),JSON.stringify({files:[{sourceRelativePath:'[规则书]测试.pdf',chunkPath:resolve(root,'outside.json')}]}));
  try{expect(()=>new KeeperRuleLibrary(root).retrieve('规则')).toThrow('越界');}finally{rmSync(root,{recursive:true});}
});
test('retrieved and persisted rule evidence can authorize actual SAN, without changing the immutable module',async()=>{
  const f=fixture();f.store.create(f.state);const source=f.store.putRuleSource(f.state.id,{document:'规则书测试页',text:'本次已发生的恐怖可导致0/1点SAN损失。'});const hash=f.state.scenarioId;
  const plan={preparations:[],rule:{tool:'sanity',args:{key:'rule',successLoss:'0',failureLoss:'1',ref:source.id,exposure:'rule-lookup',reason:'已发生且有独立规则依据的恐怖'}},branches:{default:{proposal:proposal(),draft:{publicText:'眼前的形体已经显露。',privateTexts:[]}}}};
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:plan);
  try{const result=await new KeeperHarness(ai,f.store,{protocol:'transaction',model:'author',reviewModel:'review',rng:()=>80}).run(f.state,f.pack,f.store.newTurn(f.state,input()));expect(result.state.players[0].san).toBe(f.state.players[0].san-1);expect(f.store.pack(hash).sources.some(s=>s.id===source.id)).toBe(false);}finally{f.db.close();}
});
