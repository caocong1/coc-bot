import { describe, expect, test } from 'bun:test';
import { meleeWinner, weaponDamage } from '../../src/keeper/combat';
import { makeRuleReceipt, applyReceipt,resolveCheck } from '../../src/keeper/rules';
import { fixture, input } from './fixtures';

function combatFixture() {
  const f=fixture();f.db.close();
  const pack=structuredClone(f.pack);
  pack.npcs[0].combat={hp:10,dex:65,fighting:50,dodge:30,armor:1,damage:'1d3',damageBonus:'0',impale:false,attacks:1};
  f.state.players[0].attributes.dex=70;f.state.players[0].skills.格斗=60;
  return {...f,pack};
}
function start(f:ReturnType<typeof combatFixture>) {
  const r=makeRuleReceipt('combat_start',{key:'start',npcIds:['liang'],players:[101,102],readied:[],reason:'测试：原文有属性的NPC已发起近战'},f.state,input('start'),f.pack,()=>30);applyReceipt(f.state,r);return r;
}
describe('CoC combat adjudication',()=>{
  test('receipt explains why two successful rolls can still cause injury, without changing the opposed result',()=>{
    const f=combatFixture();Object.assign(f.pack.npcs[0].combat!,{fighting:40,damage:'1d6',damageBonus:'-1'});f.state.players[0].skills.闪避=27;
    start(f);applyReceipt(f.state,makeRuleReceipt('combat_act',{key:'wait',action:'wait',reason:'本人让过这次行动'},f.state,input('wait'),f.pack));
    applyReceipt(f.state,makeRuleReceipt('combat_act',{key:'attack',action:'attack',targetId:'pc:101',bonus:0,reason:'NPC当次近战'},f.state,input('declared'),f.pack,()=>{throw Error('no roll until defense');}));
    const dice=[3,15],r=makeRuleReceipt('combat_defend',{key:'defend',defense:'dodge',reason:'本人闪避'},f.state,input('response','我闪避。'),f.pack,(_min,max)=>dice.shift()??max);
    expect(dice).toHaveLength(0);expect(r.result.text).toContain('D100=3/40（要求常规，阈值 40）：极难成功');expect(r.result.text).toContain('D100=15/27（要求常规，阈值 27）：常规成功');expect(r.result.playerEffects?.[0].hpLoss).toBe(5);
    const below=resolveCheck(13,60,'extreme');expect(below).toMatchObject({level:'hard',passed:false});expect(below.text).toContain('要求极难');expect(below.text).toContain('失败（只达到困难成功）');
  });
  test('dodge wins equal success; fight back loses equal success; two failures do no damage',()=>{
    expect(meleeWinner('regular','regular','dodge')).toBe('defender');
    expect(meleeWinner('regular','regular','fight_back')).toBe('attacker');
    expect(meleeWinner('failure','failure','fight_back')).toBe('none');
    expect(meleeWinner('failure','regular','fight_back')).toBe('defender');
  });
  test('extreme blunt and impaling damage differ; ordinary counters do not maximize',()=>{
    expect(weaponDamage('1d3','1d4',false,true,()=>2)).toBe(7);
    // CoC7: small knife 1D4 + DB 1D4 => extreme 1D4 + 8.
    let rolls=0;expect(weaponDamage('1d4','1d4',true,true,()=>{rolls++;return 2;})).toBe(10);expect(rolls).toBe(1);
    expect(weaponDamage('1d4','-1',true,true,()=>2)).toBe(5);
    expect(weaponDamage('1d3','1d4',false,false,()=>2)).toBe(4);
  });
  test('DEX order includes readied firearm bonus and NPC health persists',()=>{
    const f=combatFixture();f.state.players[1].weapons=[{name:'手枪',skill:'手枪',damage:'1d10',firearm:true,impale:true,ammo:6}];
    const r=makeRuleReceipt('combat_start',{key:'start',npcIds:['liang'],players:[101,102],readied:['pc:102'],reason:'测试：玩家事先已明确拔枪'},f.state,input('start'),f.pack,()=>30);
    expect(r.result.combat?.order).toEqual(['pc:102','pc:101','npc:liang']);
    const dead=combatFixture();dead.state.npcHealth={liang:0};expect(()=>start(dead)).toThrow('失能');
  });
  test('NPC without source stats cannot be assigned invented combat values',()=>{
    const f=combatFixture();delete f.pack.npcs[0].combat;expect(()=>start(f)).toThrow('战斗属性');
  });
  test('PC attack resolves opposed grades and armor, no push offer',()=>{
    const f=combatFixture();start(f);let values=[30,30,3];
    const r=makeRuleReceipt('combat_act',{key:'attack',action:'attack',targetId:'npc:liang',weapon:'unarmed',defense:'fight_back',bonus:0,reason:'测试：玩家声明挥拳'},f.state,input('attack'),f.pack,()=>values.shift()!);
    expect(r.result.npcHealth?.liang).toBe(8);expect(r.result.pending).toBeUndefined();applyReceipt(f.state,r);expect(f.state.combat?.order[f.state.combat.index]).toBe('npc:liang');
  });
  test('cannot take another player turn or bypass a battle with raw damage',()=>{
    const f=combatFixture();start(f);
    expect(()=>makeRuleReceipt('combat_act',{key:'attack',action:'wait',reason:'测试'},f.state,input('other','我攻击','action',102),f.pack)).toThrow('还没轮到');
    expect(()=>makeRuleReceipt('harm',{key:'cheat',formula:'99',ignoreArmor:true,ref:'radio-hall',reason:'测试'},f.state,input(),f.pack)).toThrow('战斗伤害');
  });
  test('NPC attack waits for actual target input and cannot choose same-turn defense',()=>{
    const f=combatFixture();start(f);
    applyReceipt(f.state,makeRuleReceipt('combat_act',{key:'wait',action:'wait',reason:'测试：玩家等候'},f.state,input('wait'),f.pack));
    const declared=input('npc-attack');
    const attack=makeRuleReceipt('combat_act',{key:'attack',action:'attack',targetId:'pc:101',bonus:0,reason:'测试：轮到NPC'},f.state,declared,f.pack);applyReceipt(f.state,attack);
    expect(f.state.combat?.pending?.targetUserId).toBe(101);expect(attack.result.playerEffects).toBeUndefined();
    expect(()=>makeRuleReceipt('combat_defend',{key:'defend',defense:'dodge',weapon:'unarmed',reason:'测试'},f.state,declared,f.pack)).toThrow('后续输入');
    expect(()=>makeRuleReceipt('combat_defend',{key:'defend',defense:'dodge',reason:'测试'},f.state,input('reply','我替队友选闪避','action',102),f.pack)).toThrow('这名玩家');
    let values=[30,20];const reply=makeRuleReceipt('combat_defend',{key:'defend',defense:'dodge',reason:'测试：目标玩家选择躲开'},f.state,input('defend','我闪避'),f.pack,()=>values.shift()!);
    expect(reply.result.playerEffects).toEqual([]);applyReceipt(f.state,reply);expect(f.state.combat?.pending).toBeNull();
  });
  test('firearms consume known ammunition, diving applies penalty and sacrifices next action',()=>{
    const f=combatFixture();f.state.players[0].skills.手枪=60;f.state.players[0].weapons=[{name:'手枪',skill:'手枪',damage:'1d10',firearm:true,impale:true,ammo:2}];start(f);
    let values=[30,5,0,5,4];
    const r=makeRuleReceipt('combat_act',{key:'gun',action:'attack',targetId:'npc:liang',weapon:'手枪',defense:'dive',bonus:0,reason:'测试：玩家明确开一枪'},f.state,input('gun'),f.pack,()=>values.shift()!);
    expect(r.result.ammoUsed?.count).toBe(1);applyReceipt(f.state,r);expect(f.state.players[0].weapons?.[0].ammo).toBe(1);expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:102');
    const g=combatFixture();g.state.players[0].skills.手枪=60;g.state.players[0].weapons=[{name:'手枪',skill:'手枪',damage:'1d10',firearm:true,impale:true,ammo:null}];start(g);
    expect(()=>makeRuleReceipt('combat_act',{key:'gun',action:'attack',targetId:'npc:liang',weapon:'手枪',defense:'none',bonus:0,reason:'测试'},g.state,input('gun'),g.pack)).toThrow('弹药');
  });
  test('card rate of fire and malfunction persist instead of allowing unlimited shots',()=>{
    const f=combatFixture();f.state.players[0].skills.手枪=60;f.state.players[0].weapons=[{name:'手枪',skill:'手枪',damage:'1d10',firearm:true,impale:true,ammo:6,maxShots:1,malfunction:99}];start(f);
    const args={key:'gun',action:'attack',targetId:'npc:liang',weapon:'手枪',defense:'none',bonus:0,reason:'测试：按声明开枪'};
    expect(()=>makeRuleReceipt('combat_act',{...args,shots:3},f.state,input('burst'),f.pack)).toThrow('射速');
    const jam=makeRuleReceipt('combat_act',args,f.state,input('jam'),f.pack,()=>99);applyReceipt(f.state,jam);expect(f.state.players[0].weapons![0].jammed).toBe(true);expect(f.state.players[0].weapons![0].ammo).toBe(5);expect(jam.result.npcHealth?.liang).toBe(10);
  });
});
