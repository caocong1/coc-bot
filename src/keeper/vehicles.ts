import type { ChaseParticipant, ChaseState, KeeperState, ScenarioChase, ScenarioPack, ToolReceipt } from './types';
import { injury } from './combat';
import { percentile, resolveCheck, rollFormula, skillValue, type Random } from './rules';
import { integer, str } from './validation';

type Effects=NonNullable<ToolReceipt['result']['playerEffects']>;
export function vehicleProfile(p:ChaseParticipant,pack:ScenarioPack){const v=pack.vehicles?.find(v=>v.id===p.vehicleId);if(!v)throw Error('载具没有来源完整的固定档案');return v;}
export function vehicleOccupants(p:ChaseParticipant,chase:ChaseState){return chase.participants.filter(t=>t.id===p.id||t.passengerOf===p.id);}
export function drivingValue(id:string,skill:string,state:KeeperState,pack:ScenarioPack):number {
  if(id.startsWith('pc:'))return skillValue(state.players.find(p=>`pc:${p.userId}`===id)!,skill);
  const n=pack.npcs.find(n=>`npc:${n.id}`===id),value=n?.skills?.[skill]??n?.chase?.skills[skill];if(value===undefined)throw Error('NPC没有来源明确的驾驶技能');return value;
}
export function vehicleImpact(p:ChaseParticipant,buildLoss:number,damageFormula:string,chase:ChaseState,state:KeeperState,pack:ScenarioPack,rng:Random,effects:Effects,npcHealth:Record<string,number>,logs:string[]):void {
  const vehicle=vehicleProfile(p,pack),before=p.vehicleBuild??vehicle.build;p.vehicleBuild=Math.max(0,before-buildLoss);
  const catastrophic=buildLoss>=vehicle.build;
  for(const occupant of vehicleOccupants(p,chase)) {
    const pc=state.players.find(pc=>`pc:${pc.userId}`===occupant.id);
    if(pc) {
      if(pc.conditions.includes('死亡'))continue;
      let fatal=false,formula=damageFormula;
      if(catastrophic){if(vehicle.catastrophe==='fatal')fatal=true;else{const eject=resolveCheck(percentile(0,rng),pc.luck,'regular');logs.push(`${pc.name}事故脱出幸运：${eject.text}`);fatal=!eject.passed;formula='2d10';}}
      const effect=fatal?{userId:pc.userId,hpLoss:pc.hp,conditions:['死亡']}:injury(pc,rollFormula(formula,rng),rng);effects.push(effect);logs.push(`${pc.name}事故伤害${effect.hpLoss}${effect.conditions.length?`，${effect.conditions.join('、')}`:''}`);
    } else {const npc=pack.npcs.find(n=>`npc:${n.id}`===occupant.id);if(!npc?.combat)throw Error('NPC乘员缺少明确HP');npcHealth[npc.id]=Math.max(0,(npcHealth[npc.id]??state.npcHealth?.[npc.id]??npc.combat.hp)-(catastrophic?npc.combat.hp:rollFormula(damageFormula,rng)));}
  }
  logs.push(`载具体格${before}→${p.vehicleBuild}${catastrophic?'，单次灾难性毁坏':''}`);
  if(!p.vehicleBuild)for(const occupant of vehicleOccupants(p,chase)){occupant.status='out';occupant.remaining=0;} // stopped, NOT escaped
}
/** Driver-only movement; passengers keep their own DEX actions and share position. */
export function vehicleMove(p:ChaseParticipant,step:Record<string,unknown>,route:ScenarioChase,chase:ChaseState,state:KeeperState,pack:ScenarioPack,rng:Random) {
  const vehicle=vehicleProfile(p,pack),logs:string[]=[],effects:Effects=[],npcHealth={...state.npcHealth};
  const speed=integer(step.speed??1,1,5),spend=integer(step.spend??0,0,2);if(p.remaining<1+spend)throw Error('载具行动点不足');
  const to=step.to===undefined?p.position+speed:integer(step.to,0,route.length);if(to!==p.position+speed||to>route.length)throw Error('载具加速必须预先声明1至5位置，不能借此跳过路线');
  if(step.action==='break') {
    if(speed!==1||spend)throw Error('撞击障碍不能同时购买越障奖励或跳过多个位置');
    const obstacle=route.obstacles.find(o=>o.at===to&&o.kind==='barrier'&&o.hp!==undefined);if(!obstacle)throw Error('没有可冲撞的明确耐久障碍');
    const hp=chase.barrierHp[obstacle.id];if(hp<=0)throw Error('障碍已毁');
    const damage=Array.from({length:p.vehicleBuild??vehicle.build},()=>rng(1,10)).reduce((a,b)=>a+b,0);chase.barrierHp[obstacle.id]=Math.max(0,hp-damage);
    if(damage<hp){vehicleImpact(p,vehicle.build,'2d10',chase,state,pack,rng,effects,npcHealth,logs);logs.push('冲撞未能破坏障碍，载具被毁，没有穿过。');}
    else {const bodyDamage=Math.floor(hp/2);p.vehicleBuild=Math.max(0,(p.vehicleBuild??vehicle.build)-Math.floor(bodyDamage/10));p.position=to;logs.push(`撞破障碍，载具承受${bodyDamage}耐久伤害（每满10降低1体格），到达位置${to}`);if(!p.vehicleBuild)for(const o of vehicleOccupants(p,chase)){o.status='out';o.remaining=0;}}
  } else {
    const basePenalty=speed>=4?2:speed>=2?1:0,damaged=(p.vehicleBuild??vehicle.build)<=Math.floor(vehicle.build/2)?1:0;
    const skill=String(step.skill??vehicle.skill);const value=drivingValue(p.id,skill,state,pack);
    for(let location=p.position+1;location<=to;location++) {
      const obstacle=route.obstacles.find(o=>o.at===location&&!(o.kind==='barrier'&&chase.barrierHp[o.id]<=0));
      if(obstacle){if(!obstacle.skills.includes(skill))throw Error('载具无法用该技能通过此障碍，不能套步行攀爬');
        const check=resolveCheck(percentile(Math.max(-2,spend-basePenalty-damaged),rng),value,obstacle.difficulty);logs.push(`驾驶通过${obstacle.name}：${check.text}`);
        if(!check.passed){const delay=rng(1,3);p.delay+=delay;const formula=obstacle.difficulty==='extreme'?'1d10':obstacle.difficulty==='hard'?'1d6':'1d3-1';vehicleImpact(p,rollFormula(formula,rng),formula,chase,state,pack,rng,effects,npcHealth,logs);logs.push(`事故延误${delay}行动点`);if(obstacle.kind==='hazard')p.position=location;break;}
      }
      p.position=location;
    }
  }
  p.remaining=Math.max(0,p.remaining-1-spend);const paid=Math.min(p.remaining,p.delay);p.remaining-=paid;p.delay-=paid;
  for(const o of vehicleOccupants(p,chase))o.position=p.position;
  if(route.escapeAt.includes(p.position)&&p.side==='fleeing'&&p.status==='active')for(const o of vehicleOccupants(p,chase)){o.status='escaped';o.remaining=0;}
  logs.push(`载具到达位置${p.position}，本轮余${p.remaining}行动点。`);return {logs,effects,npcHealth};
}
