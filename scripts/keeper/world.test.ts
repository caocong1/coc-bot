import { expect, test } from 'bun:test';
import { fixture, input, proposal, ScriptAI } from './fixtures';
import { parseProposal, reduceTurn } from '../../src/keeper/reducer';
import { seedWorld, worldContext } from '../../src/keeper/world/kernel';
import type { WorldCommand, WorldEntity, WorldTask } from '../../src/keeper/world/types';
import { KeeperHarness } from '../../src/keeper/harness';
import { validateScenario } from '../../src/keeper/scenario';
import { readWorldCurrent } from '../../src/keeper/world/read';

const ref='world-fixture',why={refs:[ref],reason:'原创夹具中已固定的世界因果'};
function item(id:string,props:Record<string,string|number|boolean|null>={},kind:WorldEntity['kind']='object',locationId='place:hall'):WorldEntity {return {id,kind,name:id,locationId,props,refs:[ref],origin:'module'};}
function rig(){const f=fixture();f.pack=structuredClone(f.pack);f.pack.sources.push({id:ref,document:'原创因果世界测试',text:'雨从开窗进入屋内，潮湿与通电造成风险。断电设备不能运行。门有实际通行时间，人物不能瞬移。物品唯一，计划可被阻断，NPC不知道远处私事。'});f.pack.world={entities:[],links:[],rules:[],tasks:[]};const step=(operations:Parameters<typeof proposal>[0],id='world-turn',actorId=101)=>f.state=reduceTurn(f.state,f.pack,input(id,'实际行动','action',actorId),parseProposal(proposal(operations),f.state),[]);const commands=(changes:WorldCommand[],id='world-turn',actorId=101)=>step([{type:'world',changes}],id,actorId);return Object.assign(f,{step,commands});}
const set=(entityId:string,key:string,old:string|number|boolean|null,value:string|number|boolean|null):WorldCommand=>({kind:'set',entityId,key,expected:{known:true,value:old},value,...why});
function task(id:string,actorId:string,dueSecond:number,effects:WorldTask['effects']):WorldTask{return {id,actorId,startSecond:0,dueSecond,conditions:[],effects,basis:[ref],refs:[ref],reason:'事先固定的具体计划',status:'pending'};}

test('rain, windows and powered equipment form a timed causal chain; closing a window invalidates the pending consequence',()=>{
  const f=rig();try{f.pack.world!.entities=[item('world-rain',{raining:false},'weather'),item('world-window',{open:true}),item('world-floor',{wet:false}),item('world-wire',{powered:true,hazard:false})];f.pack.world!.rules=[{id:'rain-in',conditions:[{entityId:'world-rain',key:'raining',equals:true},{entityId:'world-window',key:'open',equals:true}],effects:[{kind:'set',entityId:'world-floor',key:'wet',value:true}],delaySeconds:30,once:false,...why},{id:'short',conditions:[{entityId:'world-floor',key:'wet',equals:true},{entityId:'world-wire',key:'powered',equals:true}],effects:[{kind:'set',entityId:'world-wire',key:'hazard',value:true}],delaySeconds:0,once:false,...why}];
    f.commands([set('world-rain','raining',false,true)]);f.step([{type:'time',minutes:20/60,reason:'实际过去20秒'}]);f.commands([set('world-window','open',true,false)]);f.step([{type:'time',minutes:20/60,reason:'实际又过去20秒'}]);expect(f.state.world!.entities['world-floor'].props.wet).toBe(false);expect(Object.values(f.state.world!.tasks).some(t=>t.status==='cancelled')).toBe(true);
    f.commands([set('world-window','open',false,true)]);f.step([{type:'time',minutes:31/60,reason:'开窗后经过31秒'}]);expect(f.state.world!.nowSecond).toBe(71);expect(f.state.world!.entities['world-floor'].props.wet).toBe(true);expect(f.state.world!.entities['world-wire'].props.hazard).toBe(true);expect(f.state.world!.pendingEvents.filter(e=>e.kind==='execute').map(e=>e.atSecond)).toEqual([70,70]);
  }finally{f.db.close();}
});
test('conditional old values preserve first-established details and distinguish unknown from false',()=>{
  const f=rig();try{f.pack.world!.entities=[item('world-window',{open:false})];f.commands([{kind:'set',entityId:'world-window',key:'paint',expected:{known:false},value:'green',...why}]);const before=structuredClone(f.state);
    expect(()=>f.commands([{kind:'set',entityId:'world-window',key:'open',expected:{known:false},value:true,...why}])).toThrow('旧值');expect(f.state).toEqual(before);
    expect(()=>f.commands([{kind:'set',entityId:'world-window',key:'paint',expected:{known:true,value:'blue'},value:'red',...why}])).toThrow('旧值');expect(f.state.world!.entities['world-window'].props.paint).toBe('green');
    expect(()=>f.commands([{kind:'set',entityId:'pc:101',key:'hp',expected:{known:false},value:99,...why}])).toThrow('角色规则');
  }finally{f.db.close();}
});
test('frozen physical constraints reject starting a device without power',()=>{
  const f=rig();try{f.pack.world!.entities=[item('world-motor',{powered:false,running:false})];f.pack.world!.constraints=[{id:'needs-power',when:[{entityId:'world-motor',key:'powered',equals:false}],requires:[{entityId:'world-motor',key:'running',equals:false}],...why}];expect(()=>f.commands([set('world-motor','running',false,true)])).toThrow('needs-power');expect(f.state.world).toBeUndefined();}finally{f.db.close();}
});
test('NPC plans reserve activity, obey travel time and cancel when the actual door closes',()=>{
  const f=rig();try{f.pack.world!.entities=[item('world-door',{open:true})];f.pack.world!.links=[{id:'hall-door',fromId:'place:hall',toId:'place:archive',seconds:30,bidirectional:true,conditions:[{entityId:'world-door',key:'open',equals:true}],refs:[ref]}];
    expect(()=>f.commands([{kind:'plan',task:task('too-fast','npc:liang',10,[{kind:'relocate',entityId:'npc:liang',fromId:'place:hall',toId:'place:archive'}]),...why}])).toThrow('最短');
    f.commands([{kind:'plan',task:task('walk','npc:liang',30,[{kind:'relocate',entityId:'npc:liang',fromId:'place:hall',toId:'place:archive'}]),...why}]);expect(()=>f.commands([{kind:'plan',task:task('double','npc:liang',40,[]),...why}])).toThrow('同时');
    f.step([{type:'time',minutes:10/60,reason:'门关闭前实际10秒'}]);f.commands([set('world-door','open',true,false)]);f.step([{type:'time',minutes:25/60,reason:'计划到期'}]);expect(f.state.world!.tasks.walk.status).toBe('cancelled');expect(f.state.npcLocations?.liang??'hall').toBe('hall');
    expect(()=>f.step([{type:'move',users:[101],sceneId:'archive',reason:'试图绕过关门状态'}])).toThrow('阻断');
  }finally{f.db.close();}
});
test('a unique object cannot be copied, and a prior pickup invalidates an NPC plan',()=>{
  const f=rig();try{f.pack.world!.entities=[item('world-key')];f.commands([{kind:'plan',task:task('take-key','npc:liang',10,[{kind:'relocate',entityId:'world-key',fromId:'place:hall',toId:'npc:liang'}]),...why}]);f.commands([{kind:'transfer',objectId:'world-key',fromId:'place:hall',toId:'pc:101',...why}]);expect(f.state.players[0].inventory.filter(i=>i==='world-key')).toHaveLength(1);
    expect(()=>f.commands([{kind:'transfer',objectId:'world-key',fromId:'place:hall',toId:'pc:102',...why}])).toThrow('不在');f.step([{type:'time',minutes:11/60,reason:'NPC计划到期'}]);expect(f.state.world!.tasks['take-key'].status).toBe('cancelled');expect(f.state.world!.entities['world-key'].locationId).toBe('pc:101');
    expect(()=>f.commands([{kind:'transfer',objectId:'world-key',fromId:'pc:101',toId:'pc:102',...why}],'steal',102)).toThrow('另一PC');
  }finally{f.db.close();}
});
test('a distant NPC cannot acquire private events or retroactively witness them; actual conversation can transmit them',()=>{
  const f=rig();try{f.state.players[0].sceneId='archive';f.pack.world!.entities=[item('world-paper',{marked:false},'object','place:archive')];f.commands([set('world-paper','marked',false,true),{kind:'inspect',entityId:'world-paper',keys:['marked'],observers:['pc:101'],...why}]);const eventId=f.state.world!.lastEvents.at(-1)!.id;
    expect(()=>f.commands([{kind:'notice',speakerId:'pc:101',eventId,listeners:['npc:liang'],mode:'told',...why}])).toThrow('跨地点');f.step([{type:'move',users:[101],sceneId:'hall',reason:'本人返回同伴处'}]);
    expect(()=>f.commands([{kind:'notice',speakerId:'pc:101',eventId,listeners:['npc:liang'],mode:'witness',...why}])).toThrow('当时目击');f.commands([{kind:'notice',speakerId:'pc:101',eventId,listeners:['npc:liang'],mode:'told',...why}]);expect(f.state.world!.knowledge['npc:liang'].some(k=>k.eventId===eventId&&k.mode==='told')).toBe(true);
  }finally{f.db.close();}
});
test('long time jumps execute intermediate plant stages and side effects, not just the final appearance',()=>{
  const f=rig();try{f.pack.world!.entities=[item('world-plant',{stage:'seed',water:2},'plant')];f.pack.world!.tasks=[{...task('sprout','npc:liang',10,[{kind:'set',entityId:'world-plant',key:'stage',value:'sprout'},{kind:'set',entityId:'world-plant',key:'water',value:1}]),actorId:undefined},{...task('flower','npc:liang',20,[{kind:'set',entityId:'world-plant',key:'stage',value:'flower'},{kind:'set',entityId:'world-plant',key:'water',value:0}]),actorId:undefined}];f.step([{type:'time',minutes:10,reason:'实际等待十分钟'}]);expect(f.state.world!.entities['world-plant'].props).toEqual({stage:'flower',water:0});expect(f.state.world!.pendingEvents.filter(e=>e.kind==='execute').map(e=>e.atSecond)).toEqual([10,20]);}finally{f.db.close();}
});
test('world event journal and session commit roll back together, and an approved replay does not repeat events',async()=>{
  const f=rig();f.pack.world!.entities=[item('world-window',{open:false})];f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);const turn=f.store.newTurn(f.state,input('world-atomic'));
  const plan={preparations:[],rule:null,branches:{default:{proposal:proposal([{type:'world',changes:[set('world-window','open',false,true)]}]),draft:{publicText:'窗被打开了。',privateTexts:[]}}}};
  const ai=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:plan),h=new KeeperHarness(ai,f.store,{protocol:'transaction',model:'a',reviewModel:'b'});
  try{const result=await h.run(f.state,f.pack,turn);f.db.exec("CREATE TRIGGER fail_world_commit BEFORE UPDATE ON keeper_sessions BEGIN SELECT RAISE(ABORT,'test interrupted'); END");expect(()=>f.store.commit(turn,result.state,result.draft,result.audit)).toThrow('test interrupted');expect(f.db.query('SELECT * FROM keeper_world_events').all()).toHaveLength(0);expect(f.store.state(f.state.id)?.world).toBeUndefined();f.db.exec('DROP TRIGGER fail_world_commit');const replay=await h.run(f.state,f.pack,turn);f.store.commit(turn,replay.state,replay.draft,replay.audit);expect(ai.calls).toHaveLength(2);expect(f.db.query('SELECT * FROM keeper_world_events').all()).toHaveLength(1);expect(()=>f.store.commit(turn,replay.state,replay.draft,replay.audit)).toThrow();expect(f.db.query('SELECT * FROM keeper_world_events').all()).toHaveLength(1);}finally{f.db.close();}
});
test('a large backing world keeps local context bounded without deleting distant entities',()=>{
  const f=rig();try{f.pack.world!.entities=Array.from({length:2000},(_,i)=>item(`world-plant-${i}`,{stage:'flower'},'plant',i<80?'place:hall':'place:archive'));const w=seedWorld(f.state,f.pack),view=worldContext(w,['hall'],101)!;expect(view.entities!.length).toBeLessThanOrEqual(40);expect(JSON.stringify(view).length).toBeLessThan(30000);expect(Object.keys(w.entities).length).toBeGreaterThan(2000);expect(view.omittedEntities).toBeGreaterThan(1900);}finally{f.db.close();}
});

test('working and cut telephone links change knowledge, never physical access',()=>{
  const f=rig();try{f.state.players[0].sceneId='archive';f.pack.world!.entities=[item('world-wire',{connected:true}),item('world-secret',{marked:false},'object','place:archive'),item('world-door',{open:false})];f.pack.world!.links=[{id:'phone',kind:'communication',fromId:'place:archive',toId:'place:hall',seconds:0,bidirectional:true,conditions:[{entityId:'world-wire',key:'connected',equals:true}],refs:[ref]},{id:'door',fromId:'place:archive',toId:'place:hall',seconds:30,bidirectional:true,conditions:[{entityId:'world-door',key:'open',equals:true}],refs:[ref]}];
    f.commands([{kind:'inspect',entityId:'world-secret',keys:['marked'],observers:['pc:101'],...why}]);const eventId=f.state.world!.lastEvents.at(-1)!.id;
    f.commands([{kind:'notice',speakerId:'pc:101',eventId,listeners:['npc:liang'],mode:'told',...why}]);expect(f.state.world!.knowledge['npc:liang'].some(k=>k.eventId===eventId&&k.mode==='told')).toBe(true);
    expect(()=>f.step([{type:'move',users:[101],sceneId:'hall',reason:'电话不允许传送'}])).toThrow('阻断');f.commands([set('world-wire','connected',true,false)]);
    expect(()=>f.commands([{kind:'notice',speakerId:'pc:101',eventId,listeners:['npc:liang'],mode:'told',...why}])).toThrow('跨地点');
    expect(()=>f.commands([{kind:'link',link:{id:'delayed-phone',kind:'communication',fromId:'place:archive',toId:'place:hall',seconds:10,bidirectional:true,conditions:[],refs:[ref]},...why}])).toThrow('零延迟');
  }finally{f.db.close();}
});

test('initial held items keep identity through nested containers, and legacy edits cannot desynchronize them',()=>{
  const f=rig();try{f.state.players[0].inventory=['皮包','钢笔'];f.commands([]);const w=f.state.world!;expect(w.entities['inventory:101:0'].name).toBe('皮包');
    f.commands([{kind:'transfer',objectId:'inventory:101:1',fromId:'pc:101',toId:'inventory:101:0',...why}]);expect(f.state.players[0].inventory).toEqual(['皮包','钢笔']);
    expect(()=>f.commands([{kind:'transfer',objectId:'inventory:101:1',fromId:'inventory:101:0',toId:'pc:102',...why}],'steal-nested',102)).toThrow('另一PC');
    expect(()=>f.commands([{kind:'plan',task:task('steal-bag','npc:liang',10,[{kind:'relocate',entityId:'inventory:101:1',fromId:'inventory:101:0',toId:'npc:liang'}]),...why}])).toThrow('PC身上');
    f.commands([{kind:'transfer',objectId:'inventory:101:0',fromId:'pc:101',toId:'pc:102',...why}]);expect(f.state.players[0].inventory).toEqual([]);expect(f.state.players[1].inventory).toContain('钢笔');
    expect(()=>f.step([{type:'item',userId:102,name:'钢笔',action:'remove',...why}],'legacy-remove',102)).toThrow('唯一物件');
    expect(()=>f.commands([{kind:'create',entity:item('world-free-gun',{},'object','pc:101'),...why}])).toThrow('凭空');
  }finally{f.db.close();}
});

test('preparation rejects dangling graphs, impossible effects, invented plan causes and overlapping NPC activity',()=>{
  const f=rig();try{
    f.pack.world!.entities=[item('world-bad',{},'object','world-missing')];expect(()=>validateScenario(f.pack)).toThrow('不存在');
    f.pack.world!.entities=[];f.pack.world!.rules=[{id:'illegal',conditions:[],effects:[{kind:'set',entityId:'npc:liang',key:'hp',value:99}],delaySeconds:0,once:true,...why}];expect(()=>validateScenario(f.pack)).toThrow('角色规则');
    f.pack.world!.rules=[];f.pack.world!.tasks=[{...task('invented','npc:liang',10,[]),basis:['unknown-label']}];expect(()=>validateScenario(f.pack)).toThrow('不存在的依据');
    f.pack.world!.tasks=[task('walk-a','npc:liang',10,[]),task('walk-b','npc:liang',20,[])];expect(()=>validateScenario(f.pack)).toThrow('同时');
    f.pack.world!.tasks=[];f.commands([{kind:'plan',task:task('working','npc:liang',10,[]),...why}]);expect(()=>f.step([{type:'npc_move',npcId:'liang',sceneId:'archive',reason:'不能绕过当前身体预约'}])).toThrow('占用身体');
  }finally{f.db.close();}
});

test('archive reads and original context survive an independent reviewer outage without reauthoring or new dice',async()=>{
  const f=rig();f.pack.world!.entities=[item('world-switch',{on:false})];f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);
  try{for(let i=0;i<30;i++){const turn=f.store.newTurn(f.state,input(`old-world-${i}`));f.commands([set('world-switch','on',i%2!==0,i%2===0)],turn.input.id);f.store.commit(turn,f.state,{publicText:'',privateTexts:[]},{});}
    expect(f.state.world!.lastEvents.some(e=>e.id==='world-event-1')).toBe(false);expect(f.store.worldHistory(f.state.id,'world-switch',0).total).toBe(30);
    const turn=f.store.newTurn(f.state,input('archived-cause'));let author=0;
    const plan={preparations:[],rule:null,branches:{default:{proposal:proposal([{type:'world',changes:[{...set('world-switch','on',false,true),causes:['world-event-1']}]}]),draft:{publicText:'开关被拨了回去。',privateTexts:[]}}}};
    const ai=new ScriptAI(system=>{if(system.includes('独立 CoC 回合事务'))throw Error('review offline');return author++===0?{read:{world:{eventIds:['world-event-1'],entityHistory:'world-switch',offset:0}}}:plan;});
    await expect(new KeeperHarness(ai,f.store,{protocol:'transaction',model:'a',reviewModel:'b'}).run(f.state,f.pack,turn)).rejects.toThrow('保存待审候选');expect(author).toBe(2);expect(f.store.receipts(turn.id)).toEqual([]);
    const originalHashes=f.store.candidateContext(turn.id).promptHashes;
    const review=new ScriptAI((system,payload)=>{expect(system).toContain('独立 CoC 回合事务');expect(JSON.stringify(payload.worldMaterial)).toContain('world-event-1');return {approved:true,issues:[]};});
    const result=await new KeeperHarness(review,f.store,{protocol:'transaction',model:'a',reviewModel:'b'}).run(f.state,f.pack,turn);f.store.commit(turn,result.state,result.draft,result.audit);expect(review.calls).toHaveLength(1);expect((result.audit as any).candidatePromptHashes).toEqual(originalHashes);expect(f.store.worldEvents(f.state.id,['world-event-31'])[0].causes).toEqual(['world-event-1']);expect(f.db.query('SELECT COUNT(*) AS n FROM keeper_world_events').get()).toEqual({n:31});
  }finally{f.db.close();}
});

test('omitted entities remain discoverable through a paginated directory without granting character knowledge',()=>{
  const f=rig();try{f.pack.world!.entities=Array.from({length:80},(_,i)=>item(`world-plant-${i}`,{stage:'flower'},'plant'));const w=seedWorld(f.state,f.pack),page=readWorldCurrent(w,{directory:{locationId:'place:hall',kind:'plant',offset:60}});expect((page.worldDirectory as any).total).toBe(80);expect((page.worldDirectory as any).rows).toHaveLength(20);expect((page.worldDirectory as any).rows[0].id).toBe('world-plant-60');expect(readWorldCurrent(w,{entityIds:['world-plant-60'],keys:['stage','toxic']}).worldEntities[0]).toMatchObject({props:{stage:'flower'},unknownProperties:['toxic']});expect(w.knowledge).toEqual({});}finally{f.db.close();}
});

test('a 2000-entity world still uses one author and one review with a bounded local delta',async()=>{
  const f=rig();f.pack.world!.entities=Array.from({length:2000},(_,i)=>item(`world-plant-${i}`,{stage:'flower',detail:'叶'.repeat(900)},'plant',i<80?'place:hall':'place:archive'));f.state.scenarioId=f.store.putPack(f.pack);f.store.create(f.state);const turn=f.store.newTurn(f.state,input('large-world'));
  const ai=new ScriptAI(system=>system.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:{preparations:[],rule:null,branches:{default:{proposal:proposal([]),draft:{publicText:'叶片随气流轻轻摆动。',privateTexts:[]}}}});
  try{const result=await new KeeperHarness(ai,f.store,{protocol:'transaction',model:'a',reviewModel:'b'}).run(f.state,f.pack,turn);expect(ai.calls).toHaveLength(2);for(const call of ai.calls)expect(JSON.stringify(call.payload).length).toBeLessThan(70000);expect(Object.keys(result.state.world!.entities).length).toBeGreaterThan(2000);expect(ai.calls[1].payload.previews[0].changes.world.entities).toEqual([]);}finally{f.db.close();}
});
