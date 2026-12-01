import { expect, test } from 'bun:test';
import { fixture, input } from './fixtures';
import { applyReceipt, makeRuleReceipt } from '../../src/keeper/rules';
import { npcDamage } from '../../src/keeper/combat';

function rig(gun=false) {
  const f=fixture();f.db.close();const pack=structuredClone(f.pack);
  pack.npcs[0].name='不得公开的怪物真名';
  pack.npcs[0].combat={hp:25,dex:65,fighting:50,dodge:30,armor:0,damage:gun?'1d3':'1d6',damageBonus:'0',impale:false,attacks:1,build:1,...(gun?{firearm:true,firearmSkill:60,ammo:3,maxShots:3,malfunction:100}:{})};
  f.state.players[0].build=1;f.state.players[0].skills.格斗=60;
  f.state.combat={round:1,order:['pc:101','npc:liang'],index:0,remaining:1,skip:[],pending:null};
  const call=(tool:string,args:Record<string,unknown>,id='turn',rng=(min:number,max:number)=>max===100?30:max===9?3:min)=>makeRuleReceipt(tool,{key:'rule',reason:'测试：事先固定的来源及玩家当前声明',...args},f.state,input(id),pack,rng);
  return {...f,pack,call};
}
test('NPC firearms declare attack without dice and require the actual later player defense',()=>{
  const f=rig(true);f.state.combat!.index=1;let draws=0;
  const declared=f.call('combat_act',{action:'attack',targetId:'pc:101',bonus:0,shots:2},'attack',()=>{draws++;throw Error('should not draw');});applyReceipt(f.state,declared);
  expect(draws).toBe(0);expect(f.state.combat?.pending?.firearm).toBe(true);expect(declared.result.text).not.toContain('不得公开');
  expect(()=>f.call('combat_defend',{defense:'fight_back'},'reply')).toThrow();
  const result=f.call('combat_defend',{defense:'none'},'reply');applyReceipt(f.state,result);
  expect(f.state.npcAmmo?.liang).toBe(1);expect(f.state.players[0].hp).toBe(9);
});
test('NPC volley preserves malfunction and remaining ammo across later turns',()=>{
  const f=rig(true);f.state.combat!.index=1;f.pack.npcs[0].combat!.malfunction=99;
  applyReceipt(f.state,f.call('combat_act',{action:'attack',targetId:'pc:101',bonus:0,shots:3},'attack'));
  applyReceipt(f.state,f.call('combat_defend',{defense:'none'},'reply',(_min,max)=>max===100?100:max));
  expect(f.state.npcAmmo?.liang).toBe(2);expect(f.state.npcJammed).toEqual(['liang']);expect(f.state.players[0].hp).toBe(11);
  f.state.combat!.index=1;expect(()=>f.call('combat_act',{action:'attack',targetId:'pc:101',bonus:0},'again')).toThrow('卡壳');
});
test('NPC firearm lethal damage is real and cannot spend three full volleys via melee attacks count',()=>{
  const f=rig(true);f.pack.npcs[0].combat!.damage='20';f.pack.npcs[0].combat!.attacks=3;f.state.combat!.index=1;f.state.combat!.remaining=3;
  applyReceipt(f.state,f.call('combat_act',{action:'attack',targetId:'pc:101',bonus:0,shots:1},'attack'));
  expect(f.state.combat?.remaining).toBe(1);
  applyReceipt(f.state,f.call('combat_defend',{defense:'none'},'reply'));
  expect(f.state.players[0].conditions).toContain('死亡');expect(f.state.combat).toBeNull();
});
test('source-backed impaling cap and physical resistance are applied before armor',()=>{
  const f=rig();const n=f.pack.npcs[0];n.combat!.resistance={impalingCap:1,physicalMultiplier:.5};
  expect(npcDamage(20,n,true)).toBe(1);expect(npcDamage(7,n,false)).toBe(3);n.combat!.armor=1;expect(npcDamage(20,n,true)).toBe(0);
});
test('maneuver build gap is checked before any random draw',()=>{
  const f=rig();f.pack.npcs[0].combat!.build=4;let draws=0;
  expect(()=>f.call('combat_act',{action:'maneuver',targetId:'npc:liang',weapon:'unarmed',defense:'dodge',bonus:0,maneuver:{goal:'restrain'}},'grab',()=>{draws++;return 1;})).toThrow('体格差');
  expect(draws).toBe(0);
});
test('a successful maneuver restrains without free damage; escape requires an actual opposed turn',()=>{
  const f=rig();
  const args={action:'maneuver',targetId:'npc:liang',weapon:'unarmed',defense:'fight_back',bonus:0,maneuver:{goal:'restrain'}};
  const grab=f.call('combat_act',args,'grab');applyReceipt(f.state,grab);
  expect(f.state.combat?.holds).toEqual([{holderId:'pc:101',targetId:'npc:liang'}]);expect(f.state.npcHealth?.liang).toBe(25);expect(f.state.players[0].hp).toBe(11);
  const declaration=f.call('combat_act',{action:'maneuver',targetId:'pc:101',bonus:0,maneuver:{goal:'escape'}},'escape');applyReceipt(f.state,declaration);
  expect(f.state.combat?.pending?.bonus).toBe(-1);expect(f.state.combat?.holds).toHaveLength(1);
  const failed=f.call('combat_defend',{defense:'maneuver',maneuver:{goal:'restrain'}},'answer');applyReceipt(f.state,failed);
  expect(f.state.combat?.pending).toBeNull();
});
test('disarm persists in weapon snapshots, rejects natural claws, and pickup costs an action',()=>{
  const f=rig(true);f.pack.npcs[0].combat!.fighting=20;
  applyReceipt(f.state,f.call('combat_act',{action:'maneuver',targetId:'npc:liang',weapon:'unarmed',defense:'fight_back',bonus:0,maneuver:{goal:'disarm',targetWeapon:'firearm'}},'disarm'));
  expect(f.state.npcDisarmed).toEqual(['liang']);
  expect(()=>f.call('combat_act',{action:'attack',targetId:'pc:101',bonus:0},'shoot')).toThrow('缴械');
  applyReceipt(f.state,f.call('combat_act',{action:'recover',weapon:'firearm'},'pickup'));expect(f.state.npcDisarmed).toEqual([]);expect(f.state.combat?.order[f.state.combat.index]).toBe('pc:101');
  const natural=rig();expect(()=>natural.call('combat_act',{action:'maneuver',targetId:'npc:liang',weapon:'unarmed',defense:'fight_back',bonus:0,maneuver:{goal:'disarm',targetWeapon:'爪子'}})).toThrow('天然爪牙');
});
test('armed NPC countering a punch uses close combat damage, not rifle bullet damage',()=>{
  const f=rig(true);f.pack.npcs[0].combat!.damage='99';f.state.players[0].skills.格斗=10;let values=[90,30,2];
  const result=f.call('combat_act',{action:'attack',targetId:'npc:liang',weapon:'unarmed',defense:'fight_back',bonus:0},'punch',()=>values.shift()!);
  expect(result.result.playerEffects?.[0].hpLoss).toBe(2);expect(result.result.text).not.toContain('不得公开');
});
