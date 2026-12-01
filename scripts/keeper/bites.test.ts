import { expect, test } from 'bun:test';
import { fixture, input } from './fixtures';
import { makeRuleReceipt, applyReceipt, type Random } from '../../src/keeper/rules';

function rig(){const f=fixture();f.db.close();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:20,dex:80,fighting:30,dodge:30,armor:0,damage:'1d6',damageBonus:'1d4',impale:false,attacks:2,profiles:[{id:'claw',name:'爪击',skill:30,damage:'1d6',damageBonus:'1d4',impale:false,perRound:1},{id:'bite',name:'啃咬',skill:30,damage:'1d6',damageBonus:'0',impale:false,perRound:1,attachment:{strength:85,damage:'1d4'}}]};f.state.combat={round:1,order:['npc:liang','pc:101'],index:0,remaining:2,skip:[],pending:null};const call=(args:Record<string,unknown>,id='act',rng:Random=()=>30,tool='combat_act')=>makeRuleReceipt(tool,{key:id,reason:'固定来源攻击及实际玩家声明',...args},f.state,input(id),f.pack,rng);return {...f,call};}
test('each NPC attack profile has its own actual per-round limit, checked before RNG',()=>{
  const f=rig();applyReceipt(f.state,f.call({action:'attack',attackId:'claw',targetId:'pc:101',bonus:0},'claw'));
  let firstRolls=[80,20];applyReceipt(f.state,f.call({defense:'dodge'},'defend',()=>firstRolls.shift()!,'combat_defend'));expect(f.state.combat?.remaining).toBe(1);let draws=0;
  expect(()=>f.call({action:'attack',attackId:'claw',targetId:'pc:101'},'again',()=>{draws++;return 1;})).toThrow('本轮claw已用完');expect(draws).toBe(0);
  const bite=f.call({action:'attack',attackId:'bite',targetId:'pc:101'},'bite');expect(bite.result.combat?.pending?.attackId).toBe('bite');
});
test('a landed bite uses its own damage and attaches only after actual player defense',()=>{
  const f=rig();applyReceipt(f.state,f.call({action:'attack',attackId:'bite',targetId:'pc:101'},'bite'));expect(f.state.bites).toEqual([]);let rolls=[20,90,2];
  applyReceipt(f.state,f.call({defense:'dodge'},'defend',()=>rolls.shift()!,'combat_defend'));expect(f.state.players[0].hp).toBe(9);expect(f.state.bites?.[0]).toMatchObject({npcId:'liang',targetUserId:101,strength:85,damage:'1d4',attachedRound:1});expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:101');
});
test('maintaining a bite starts next round and replaces other attacks instead of adding free damage',()=>{
  const f=rig();f.state.bites=[{npcId:'liang',targetUserId:101,strength:85,damage:'1d4',attachedRound:1}];
  expect(()=>f.call({action:'maintain'},'same')).toThrow('本轮');f.state.combat!.round=2;
  applyReceipt(f.state,f.call({action:'maintain'},'next',()=>4));expect(f.state.players[0].hp).toBe(7);expect(f.state.bites?.[0].attachedRound).toBe(2);expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:101');
  f.state.combat!.index=0;expect(()=>f.call({action:'attack',attackId:'claw',targetId:'pc:101'},'illegal')).toThrow('正在咬住');
});
test('a PC escapes using its own STR opposed roll, failure consumes its turn and creates no push offer',()=>{
  const f=rig();f.state.bites=[{npcId:'liang',targetUserId:101,strength:85,damage:'1d4',attachedRound:1}];f.state.combat!.index=1;f.state.combat!.remaining=1;
  applyReceipt(f.state,f.call({action:'escape_bite',targetId:'npc:liang'},'fail',()=>30));expect(f.state.bites).toHaveLength(1);expect(f.state.offers).toEqual({});expect(()=>f.call({action:'escape_bite'},'free-retry')).toThrow('自己的行动');
  f.state.combat!.index=1;let rolls=[1,99];applyReceipt(f.state,f.call({action:'escape_bite'},'escape',()=>rolls.shift()!));expect(f.state.bites).toEqual([]);
});
test('a source-backed ongoing bite can kill and cannot be removed by simply ending combat',()=>{
  const f=rig();f.state.bites=[{npcId:'liang',targetUserId:101,strength:85,damage:'20',attachedRound:1}];f.state.combat!.round=2;
  expect(()=>f.call({},'end',()=>30,'combat_end')).toThrow('仍被咬住');applyReceipt(f.state,f.call({action:'maintain'},'kill'));expect(f.state.players[0].conditions).toContain('死亡');expect(f.state.combat).toBeNull();
});

test('helpless investigators are not immune: an NPC can spend its real attack without a fabricated defense',()=>{
  const f=rig();f.state.players[0].conditions=['昏迷'];f.state.players[0].hp=5;f.state.combat!.order.push('pc:102');let values=[80,2,1];
  const r=f.call({action:'finish',attackId:'claw',targetId:'pc:101'},'helpless',()=>values.shift()!);applyReceipt(f.state,r);expect(f.state.players[0].hp).toBe(2);expect(f.state.combat?.pending).toBeNull();expect(f.state.combat?.remaining).toBe(1);expect(()=>f.call({action:'finish',attackId:'claw',targetId:'pc:101'},'extra')).toThrow('已用完');
});

test('helpless-target attack still fumbles, and cannot bypass a conscious player defense',()=>{
  const f=rig();let draws=0;expect(()=>f.call({action:'finish',targetId:'pc:101'},'conscious',()=>{draws++;return 1;})).toThrow('正常声明');expect(draws).toBe(0);
  f.state.players[0].conditions=['昏迷'];f.state.combat!.order.push('pc:102');const r=f.call({action:'finish',attackId:'claw',targetId:'pc:101'},'fumble',()=>100);applyReceipt(f.state,r);expect(f.state.players[0].hp).toBe(f.state.players[0].hpMax);expect(r.result.passed).toBe(false);
});

test('a fainted investigator cannot act or fake a defense, and is skipped by initiative',()=>{
  const f=rig();f.state.players[0].conditions=['疯狂昏厥'];f.state.combat!.order.push('pc:102');f.state.combat!.index=1;f.state.combat!.remaining=1;let draws=0;
  expect(()=>f.call({action:'wait'},'fainted',()=>{draws++;return 1;})).toThrow('当前失能');expect(draws).toBe(0);
  f.state.combat!.index=0;f.state.combat!.remaining=1;const r=f.call({action:'finish',attackId:'claw',targetId:'pc:101'},'real-npc-action',()=>100);applyReceipt(f.state,r);expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:102');expect(f.state.players[0].hp).toBe(f.state.players[0].hpMax);
});

test('an NPC keeping a bite cannot add default claw counter-damage, while dodging and reactions after release remain legal',()=>{
  for(const mode of ['combat','chase']){
    const f=rig();f.state.combat!.index=1;f.state.combat!.remaining=1;f.state.combat!.order.push('pc:102');f.state.bites=[{npcId:'liang',targetUserId:102,strength:85,damage:'1d4',attachedRound:1}];
    if(mode==='chase'){
      f.pack.chases=[{id:'road',name:'近身接触',length:5,escapeAt:[],obstacles:[],refs:[f.pack.sources[0].id]}];f.pack.npcs[0].chase={mov:9,dex:80,con:70,build:1,skills:{}};f.state.combat=null;
      f.state.chase={routeId:'road',round:1,order:['pc:101','npc:liang','pc:102'],index:0,barrierHp:{},participants:[
        {id:'pc:101',side:'fleeing',mov:7,dex:50,position:2,actions:1,remaining:1,delay:0,attacks:0,status:'active'},
        {id:'pc:102',side:'fleeing',mov:7,dex:45,position:2,actions:1,remaining:1,delay:0,attacks:0,status:'active'},
        {id:'npc:liang',side:'pursuer',mov:9,dex:80,position:2,actions:3,remaining:3,delay:0,attacks:0,status:'active'},
      ]};
    }
    const run=(defense:string,rng:Random)=>mode==='combat'?f.call({action:'attack',targetId:'npc:liang',weapon:'unarmed',defense},'counter',rng):f.call({actions:[{actorId:'pc:101',action:'attack',targetId:'npc:liang',weapon:'unarmed',defense}]},'counter',rng,'chase_round');
    let draws=0;expect(()=>run('fight_back',(_min,max)=>{draws++;return max;})).toThrow('咬住');expect(draws).toBe(0);
    const r=run('dodge',(_min,max)=>max);expect(r.result.bites).toEqual(f.state.bites);expect(r.result.playerEffects?.some(e=>e.hpLoss>0)??false).toBe(false);
    f.state.bites=[];expect(()=>run('fight_back',(_min,max)=>max)).not.toThrow();
  }
});
