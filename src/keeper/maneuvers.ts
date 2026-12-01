import type { CombatState, KeeperState, Maneuver, ScenarioPack, ToolReceipt } from './types';
import { exact, oneOf, str } from './validation';

export function parseManeuver(value:unknown):Maneuver {
  const a=exact(value,['goal','targetWeapon']);return {goal:oneOf(a.goal,['restrain','escape','disarm','trip']),...(a.targetWeapon===undefined?{}:{targetWeapon:str(a.targetWeapon)})};
}
export function maneuverPenalty(attackerBuild:number|undefined,targetBuild:number|undefined):number {
  if(attackerBuild===undefined||targetBuild===undefined)throw new Error('战技双方需要有依据的体格');
  const gap=targetBuild-attackerBuild;if(gap>=3)throw new Error('体格差至少3，无法发动该战技');return Math.max(0,gap);
}
export function validateManeuver(m:Maneuver,from:string,to:string,combat:CombatState,state:KeeperState,pack:ScenarioPack):void {
  if(m.goal==='escape'&&!combat.holds?.some(h=>h.holderId===to&&h.targetId===from))throw new Error('没有受到这名对手的束缚');
  if(m.goal==='restrain'&&combat.holds?.some(h=>h.holderId===from&&h.targetId!==to))throw new Error('已在控制另一名对手，不能再凭空多抓一人');
  if(m.goal==='disarm') {
    if(!m.targetWeapon)throw new Error('缴械需要明确实际持有的武器');
    if(to.startsWith('pc:')){if(!state.players.find(p=>`pc:${p.userId}`===to)?.weapons?.some(w=>w.name===m.targetWeapon&&!w.dropped))throw new Error('目标未持有该武器');}
    else {const n=pack.npcs.find(n=>`npc:${n.id}`===to);if(!n?.combat||state.npcDisarmed?.includes(n.id)||!(n.combat.weaponName===m.targetWeapon||n.combat.firearm&&m.targetWeapon==='firearm'))throw new Error('目标没有可缴下的该武器，不能缴械天然爪牙');}
  }
}
export function applyManeuver(m:Maneuver,from:string,to:string,combat:CombatState,result:ToolReceipt['result']):string {
  if(m.goal==='restrain'){combat.holds=[...(combat.holds??[]).filter(h=>h.holderId!==from),{holderId:from,targetId:to}];return '压制成功；被控制者的行动承受一枚惩罚骰，须实际挣脱才能自由移动';}
  if(m.goal==='escape'){combat.holds=(combat.holds??[]).filter(h=>h.holderId!==to||h.targetId!==from);return '挣脱成功，原束缚解除';}
  if(m.goal==='trip'){combat.penalties={...combat.penalties,[to]:1};return '目标陷入劣势，下一次主动行动承受一枚惩罚骰';}
  result.disarmed=[...result.disarmed??[],{participantId:to,weapon:m.targetWeapon!,dropped:true}];return '武器被打落，须实际拾取后才能再次使用';
}
