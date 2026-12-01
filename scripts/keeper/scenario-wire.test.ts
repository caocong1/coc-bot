import { expect, test } from 'bun:test';
import { applyScenarioPatches, expandScenarioWire, validateScenario, compileScenario } from '../../src/keeper/scenario';
import { fixture, ScriptAI } from './fixtures';

test('compact optional NPC/clock tuples keep private notes and false activation without turning nulls into fields',()=>{
  const f=fixture();try{const p=structuredClone(f.pack) as any;p.npcs=[[p.npcs[0].id,p.npcs[0].name,p.npcs[0].sceneId,p.npcs[0].description,p.npcs[0].motive,p.npcs[0].knowledge,p.npcs[0].refs,null,null,null,'已死者仅留档案']];p.clocks=p.clocks.map((c:any)=>[c.id,c.name,c.segments,c.trigger,c.consequence,c.refs,60,false]);const expanded=validateScenario(expandScenarioWire(p)).pack;expect(expanded.npcs[0].keeperNotes).toContain('仅留档案');expect(expanded.npcs[0].skills).toBeUndefined();expect(expanded.clocks[0].startsActive).toBe(false);expect(expanded.sources).toEqual(f.pack.sources);}finally{f.db.close();}
});
test('repair patches are immutable and cannot edit source evidence, schema or prototypes',()=>{
  const f=fixture();try{const p=f.pack as any;const result=applyScenarioPatches(p,[{op:'replace',path:['title'],value:'修订名称'}]);expect(result.title).toBe('修订名称');expect(p.title).not.toBe('修订名称');for(const path of [['sources',0,'text'],['schema'],['__proto__','polluted'],['npcs',0,'constructor']])expect(()=>applyScenarioPatches(p,[{op:'add',path,value:true}])).toThrow();expect(({} as any).polluted).toBeUndefined();}finally{f.db.close();}
});
test('source compiler repairs only the seeded patch and still independently reviews the full canonical pack',async()=>{
  const f=fixture();let reviews=0;const ai=new ScriptAI((system,payload)=>{if(system.includes('来源复核者')){reviews++;expect(payload.scenario.title).toBe('修订后的测试');return {approved:true,issues:[]};}return {patches:[{op:'replace',path:['title'],value:'修订后的测试'}]};});
  try{const result=await compileScenario(ai,'model','测试',f.pack.sources,Date.now()+2000,undefined,{candidate:f.pack as any,issues:['只修正标题']});expect(result.pack.title).toBe('修订后的测试');expect(result.pack.sources).toEqual(f.pack.sources);expect(reviews).toBe(1);expect(ai.calls).toHaveLength(2);}finally{f.db.close();}
});
