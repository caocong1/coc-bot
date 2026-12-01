import {expect,test} from 'bun:test';
import {fixture,input,proposal} from './fixtures';
import {regenerateNPCs} from '../../src/keeper/time';
import {timedEffect} from '../../src/keeper/advanced';
import {applyReceipt,makeRuleReceipt} from '../../src/keeper/rules';
import {reduceTurn} from '../../src/keeper/reducer';
import {validateScenario} from '../../src/keeper/scenario';

function rig(){const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:15,dex:100,fighting:40,dodge:40,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:1,regeneration:{hp:1,everySeconds:12}};f.state.npcHealth={liang:10};return f;}
const noDice=()=>{throw Error('Regeneration must not invent dice');};
const advance=(f:ReturnType<typeof rig>,minutes:number)=>applyReceipt(f.state,{id:'time',key:'time',tool:'time',args:{},result:{userId:101,text:'',...timedEffect(f.state,f.pack,minutes)}});

test('regeneration: two actual six-second rounds recover one HP, and further injuries do not reset an existing interval',()=>{
  const f=rig();try{advance(f,.1);expect(f.state.npcHealth?.liang).toBe(10);expect(f.state.npcRegeneration?.liang).toBe(0);f.state.npcHealth!.liang=8;advance(f,.1);expect(f.state.npcHealth?.liang).toBe(9);expect(f.state.npcRegeneration?.liang).toBeCloseTo(.2);advance(f,.1);expect(f.state.npcHealth?.liang).toBe(9);}finally{f.db.close();}
});

test('regeneration: off-screen elapsed game time preserves the same rate, caps at original HP and never resurrects',()=>{
  const f=rig();try{advance(f,.1);const next=reduceTurn(f.state,f.pack,input('walk','我在门厅等一分钟。'),proposal([{type:'time',minutes:1,reason:'玩家实际原地等候一分钟'}]),[]);expect(next.npcHealth?.liang).toBe(15);expect(next.npcRegeneration?.liang).toBeUndefined();next.npcHealth!.liang=0;Object.assign(next,regenerateNPCs(next,f.pack,1000));expect(next.npcHealth?.liang).toBe(0);expect(()=>regenerateNPCs(next,f.pack,-1)).toThrow();}finally{f.db.close();}
});

test('regeneration: ordinary combat round receipts retain healing and persist its phase',()=>{
  const f=rig();try{f.state.combat={round:1,roundSeconds:6,order:['npc:liang','pc:101'],index:1,remaining:1,skip:[],pending:null};
    for(let i=0;i<2;i++){f.state.combat!.index=1;f.state.combat!.remaining=1;applyReceipt(f.state,makeRuleReceipt('combat_cost',{key:`cost-${i}`,reason:'本人当前轮治疗的行动费用'},f.state,input(`cost-${i}`),f.pack,noDice));}
    expect(f.state.elapsedMinutes).toBeCloseTo(.2);expect(f.state.npcHealth?.liang).toBe(11);expect(f.state.npcRegeneration?.liang).toBeCloseTo(.2);
  }finally{f.db.close();}
});

test('regeneration: chase round receipts preserve the same health and clock instead of overwriting them on sync',()=>{
  const f=rig();try{f.pack.chases=[{id:'road',name:'测试路线',length:10,escapeAt:[],obstacles:[],refs:[f.pack.sources[0].id]}];f.pack.npcs[0].chase={mov:9,dex:100,con:90,build:1,skills:{}};
    f.state.chase={routeId:'road',round:1,roundSeconds:6,order:['npc:liang','pc:101'],index:1,barrierHp:{},participants:[{id:'npc:liang',side:'pursuer',mov:9,dex:100,position:1,actions:2,remaining:0,delay:0,attacks:0,status:'active'},{id:'pc:101',side:'fleeing',mov:8,dex:60,position:3,actions:1,remaining:1,delay:0,attacks:0,status:'active'}]};
    for(let i=0;i<2;i++){f.state.chase!.index=1;f.state.chase!.participants[1].remaining=1;applyReceipt(f.state,makeRuleReceipt('chase_round',{key:`wait-${i}`,actions:[{actorId:'pc:101',action:'wait'}],reason:'本人选择原地等待这一轮'},f.state,input(`wait-${i}`),f.pack,noDice));}
    expect(f.state.elapsedMinutes).toBeCloseTo(.2);expect(f.state.npcHealth?.liang).toBe(11);expect(f.state.npcRegeneration?.liang).toBeCloseTo(.2);
  }finally{f.db.close();}
});

test('scenario feedback identifies a null armor field and preserves real monster characteristics above 100',()=>{
  const f=rig();try{f.pack.npcs[0].attributes={dex:100,con:300,int:125};const pack=validateScenario(f.pack).pack;expect(pack.npcs[0].attributes?.con).toBe(300);expect(pack.npcs[0].attributes?.int).toBe(125);const bad=structuredClone(f.pack) as any;bad.npcs[0].combat.armor=null;expect(()=>validateScenario(bad)).toThrow('NPC liang combat.armor');bad.npcs[0].combat.armor=0;bad.npcs[0].combat.regeneration.everySeconds=0;expect(()=>validateScenario(bad)).toThrow('regeneration.everySeconds');}finally{f.db.close();}
});
