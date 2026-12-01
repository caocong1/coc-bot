import type { CombatState, Difficulty, KeeperInput, KeeperPC, KeeperState, ScenarioNPC, ScenarioPack, ToolReceipt } from './types';
import { applyReceipt, percentile, resolveCheck, rollFormula, skillValue, validateFormula, type Random } from './rules';
import { advanceMedicalRound, timedEffect } from './advanced';
import { applyManeuver, maneuverPenalty, parseManeuver, validateManeuver } from './maneuvers';
import { exact, integer, list, oneOf, str, strings } from './validation';
import {ownsProfileItem} from './melee-equipment';
import {ESCAPE_COMBAT_EVIDENCE,matchesRuleEvidence} from './rule-evidence';

const ranks:Record<string,number>={fumble:0,failure:0,regular:1,hard:2,extreme:3,critical:4};
/** CoC7 chapter 5: PC vs NPC uses the NPC's fixed rating to set difficulty. */
export function resistedDifficulty(value:number):Difficulty {integer(value,0,999);return value>=90?'extreme':value>=50?'hard':'regular';}
export function npcAbility(npc:ScenarioNPC,skill:string):number {
  const aliases:Record<string,string>={力量:'str',体质:'con',体型:'siz',敏捷:'dex',外貌:'app',智力:'int',意志:'pow',教育:'edu'};
  const key=aliases[skill]??skill.toLowerCase(),attribute=npc.attributes?.[key as keyof NonNullable<ScenarioNPC['attributes']>];if(attribute!==undefined)return attribute;
  if(key==='str'){const values=[...new Set(npc.combat?.profiles?.flatMap(p=>p.attachment?[p.attachment.strength]:[])??[])];if(values.length===1)return values[0];}
  if(key==='dex'&&npc.combat)return npc.combat.dex;if(key==='con'&&npc.chase)return npc.chase.con;
  const value=npc.skills?.[skill]??npc.chase?.skills[skill];if(value===undefined)throw Error('NPC没有来源明确的该属性/技能，不可编造难度');return value;
}
export function meleeWinner(attackLevel:string,defenseLevel:string,defense:'dodge'|'fight_back'):'attacker'|'defender'|'none' {
  const a=ranks[attackLevel]??0;const d=ranks[defenseLevel]??0;
  if(!a&&!d)return 'none';
  return defense==='dodge'?(a>d?'attacker':'defender'):(a>=d&&a>0?'attacker':'defender');
}
function bonusDamage(db:string,rng:Random,max=false):number {
  return /^-[12]$/.test(db)?Number(db):rollFormula(db,rng,max);
}
export function weaponDamage(formula:string,db:string,impale:boolean,extreme:boolean,rng:Random):number {
  return Math.max(0,extreme?(impale?rollFormula(formula,rng,true)+rollFormula(formula,rng)+bonusDamage(db,rng,true):rollFormula(formula,rng,true)+bonusDamage(db,rng,true)):rollFormula(formula,rng)+bonusDamage(db,rng));
}
export function npcDamage(damage:number,npc:ScenarioPack['npcs'][number],impaling:boolean,ranged=false):number {
  const c=npc.combat!;const resistance=c.resistance;
  const multiplier=ranged?(resistance?.rangedMultiplier??resistance?.physicalMultiplier??1):(resistance?.physicalMultiplier??1);
  const adjusted=impaling&&resistance?.impalingCap!==undefined?Math.min(damage,resistance.impalingCap):(resistance?.roundUp?Math.ceil:Math.floor)(damage*multiplier);
  return Math.max(0,adjusted-c.armor);
}
export function injury(pc:KeeperPC,damage:number,rng:Random) {
  const loss=Math.max(0,damage-pc.armor);const conditions:string[]=[];
  if(loss>=pc.hpMax)conditions.push('死亡');
  else if(pc.hp>0) {
    if(loss>=pc.hpMax/2){conditions.push('重伤');if(percentile(0,rng)>pc.attributes.con)conditions.push('昏迷');}
    if(pc.hp-loss<=0)conditions.push(loss>=pc.hpMax/2||pc.conditions.includes('重伤')?'濒死':'昏迷');
  }
  return {userId:pc.userId,hpLoss:Math.min(pc.hp,loss),damage:loss,conditions};
}
export function pcWeapon(pc:KeeperPC,name:string) {
  if(name==='unarmed')return {name:'徒手',skill:'格斗',damage:'1d3',firearm:false,impale:false,ammo:null,maxShots:1,malfunction:100,jammed:false};
  const weapons=pc.weapons?.filter(w=>w.name===name)??[];if(weapons.length!==1)throw new Error('角色卡没有唯一的这件武器');const weapon=weapons[0];if(weapon.dropped)throw new Error('该武器已被打落，需要先实际拾取');if(!ownsProfileItem(pc,weapon))throw Error('临时武器对应的实际物品已不在本人持有中，不能只凭旧档案使用');validateFormula(weapon.damage);return weapon;
}
export function combatReceipt(tool:string,args:Record<string,unknown>,state:KeeperState,input:KeeperInput,pack:ScenarioPack,rng:Random):ToolReceipt {
  const key=str(args.key,'key',80);str(args.reason,'战斗因果依据');
  const result:ToolReceipt['result']={userId:input.actorId,text:''};
  const base={id:`${input.id}:${key}`,key,tool,args,result};
  const actor=state.players.find(p=>p.userId===input.actorId)!;
  const health={...state.npcHealth};
  const bites=structuredClone(state.bites??[]);result.bites=bites;
  const npcLabel=(id:string)=>{const order=state.chase?.participants.map(p=>p.id)??result.combat?.order??state.combat?.order??[];return `对手${Math.max(0,order.filter(p=>p.startsWith('npc:')).indexOf(id))+1}`;};
  const npc=(id:string)=>{
    const n=pack.npcs.find(n=>`npc:${n.id}`===id);
    if(!n?.combat)throw new Error('NPC 没有来源明确的战斗属性，不能编造数值');
    validateFormula(n.combat.damage);if(!/^-[12]$/.test(n.combat.damageBonus))validateFormula(n.combat.damageBonus);
    return n as typeof n&{combat:NonNullable<typeof n.combat>};
  };
  const pc=(id:string)=>{const p=state.players.find(p=>`pc:${p.userId}`===id);if(!p)throw new Error('战斗玩家不存在');return p;};
  const scene=(id:string)=>id.startsWith('pc:')?pc(id).sceneId:state.npcLocations?.[npc(id).id]??npc(id).sceneId;
  const contact=(from:string,to:string)=>{if(!state.chase&&scene(from)!==scene(to))throw Error('近身动作需要双方实际同场；先按本人行动移动，不能隔场景攻击');};
  const alive=(id:string)=>id.startsWith('npc:')?(health[npc(id).id]??npc(id).combat.hp)>0:pc(id).hp>0&&!pc(id).conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥'].includes(c));
  if(tool==='combat_start') {
    const a=exact(args,['key','npcIds','players','readied','roundSeconds','reason']);
    const roundSeconds=integer(a.roundSeconds??6,1,60);
    if(state.combat||state.chase)throw new Error('已有战斗或追逐在进行');
    if(Object.keys(state.offers).length)throw new Error('先结算待定检定');
    const pcs=list(a.players,'players',20).map(v=>integer(v,1,Number.MAX_SAFE_INTEGER));
    const npcs=strings(a.npcIds);const readied=strings(a.readied);
    if(!pcs.includes(input.actorId)||!npcs.length||new Set(pcs).size!==pcs.length||new Set(npcs).size!==npcs.length)throw new Error('战斗参与者无效');
    const order=[...pcs.map(id=>`pc:${id}`),...npcs.map(id=>`npc:${id}`)];
    for(const id of order) {
      if(id.startsWith('pc:')){if(pc(id).sceneId!==actor.sceneId)throw new Error('战斗玩家不在现场');}
      else {const n=npc(id);if((state.npcLocations?.[n.id]??n.sceneId)!==actor.sceneId)throw new Error('对手不在现场');health[n.id]??=n.combat.hp;}
      if(!alive(id))throw new Error('不能让失能者加入战斗');
    }
    for(const id of readied)if(!order.includes(id)||(id.startsWith('pc:')?!pc(id).weapons?.some(w=>w.firearm&&w.ammo!==0):!npc(id).combat.firearm||(state.npcAmmo?.[npc(id).id]??npc(id).combat.ammo??0)<=0))throw new Error('已准备枪械声明与卡不一致');
    const dex=(id:string)=>(id.startsWith('npc:')?npc(id).combat.dex:pc(id).attributes.dex)+(readied.includes(id)?50:0);
    order.sort((a,b)=>dex(b)-dex(a)||a.localeCompare(b));
    const first=order[0];
    result.combat={round:1,roundSeconds,order,index:0,remaining:first.startsWith('npc:')?npc(first).combat.attacks:1,skip:[],pending:null,defensesUsed:{}};
    result.npcHealth=health;result.text=`战斗开始，按 DEX 顺序行动：${order.map(id=>id.startsWith('npc:')?npcLabel(id):pc(id).name).join(' → ')}。玩家仍自行选择行动与防御。`;
    return base;
  }
  if(!state.combat)throw new Error('当前没有战斗');
  const combat:CombatState=structuredClone(state.combat);
  delete combat.continuation;
  if(combat.defensesUsed)result.defensesUsed=combat.defensesUsed;
  const current=combat.order[combat.index];
  if(['combat_act','combat_task','combat_cost'].includes(tool)&&current.startsWith('pc:')&&!alive(current)||tool==='combat_defend'&&!alive(`pc:${input.actorId}`))throw Error('角色当前失能，不能伪造其主动行动或防御');
  if(['combat_act','combat_task'].includes(tool)&&current===`pc:${input.actorId}`&&state.offers[String(input.actorId)]?.treatment)throw Error('先结算本次治疗的失败选择，不能额外攻击或改做另一行动');
  const build=(id:string)=>id.startsWith('pc:')?pc(id).build:npc(id).combat.build??npc(id).chase?.build;
  const penalty=(id:string)=>Math.min(2,(combat.penalties?.[id]??0)+(combat.holds?.some(h=>h.targetId===id)?1:0));
  const diceBonus=(id:string,bonus:number)=>Math.max(-2,Math.min(2,bonus-penalty(id)));
  const outnumberedBonus=(id:string):number=>{
    if(!combat.defensesUsed)return 0;
    const creature=id.startsWith('npc:')?npc(id):undefined;if(creature?.combat.outnumberedImmune)return 0;
    return (combat.defensesUsed[id]??0)>=(creature?.combat.attacks??1)?1:0;
  };
  const recordDefense=(id:string)=>{if(combat.defensesUsed)combat.defensesUsed[id]=(combat.defensesUsed[id]??0)+1;};
  if(tool==='combat_end') {
    exact(args,['key','reason']);
    if(combat.pending)throw new Error('不能跳过玩家待定防御结束战斗');
    if(bites.some(b=>combat.order.includes(`npc:${b.npcId}`)))throw Error('仍被咬住，不能直接结束交锋跳过持续后果');
    result.combat=null;result.npcHealth=health;result.text='这场交锋已经按实际停手、分离或撤退处境结束，已受伤害和弹药消耗保留。';return base;
  }
  const effects:NonNullable<ToolReceipt['result']['playerEffects']>=[];
  const effectiveAlive=(id:string)=>{
    if(id.startsWith('npc:'))return alive(id);const p=pc(id),updates=result.playerUpdates?.filter(u=>u.userId===p.userId)??[];
    const removed=new Set(updates.flatMap(u=>u.removeConditions??[])),conditions=[...p.conditions,...effects.filter(e=>e.userId===p.userId).flatMap(e=>e.conditions)].filter(c=>!removed.has(c));
    return p.hp-effects.filter(e=>e.userId===p.userId).reduce((n,e)=>n+e.hpLoss,0)+updates.reduce((n,u)=>n+(u.hpGain??0),0)>0&&!conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥'].includes(c));
  };
  const livingBody=(id:string)=>id.startsWith('pc:')&&!pc(id).conditions.includes('死亡')&&!effects.some(e=>e.userId===pc(id).userId&&e.conditions.includes('死亡'));
  const advance=()=>{
    if(effects.length)result.playerEffects=effects;
    combat.pending=null;
    combat.holds=combat.holds?.filter(h=>effectiveAlive(h.holderId)&&effectiveAlive(h.targetId));
    for(let i=bites.length-1;i>=0;i--)if(!alive(`npc:${bites[i].npcId}`)||effects.some(e=>e.userId===bites[i].targetUserId&&e.conditions.includes('死亡')))bites.splice(i,1);
    const active=combat.order.filter(effectiveAlive);
    if(!combat.order.some(livingBody)||!active.some(id=>id.startsWith('npc:'))){result.combat=null;return;}
    if(--combat.remaining>0&&effectiveAlive(current)){result.combat=combat;return;}
    for(let i=0;i<combat.order.length*2;i++) {
      combat.index=(combat.index+1)%combat.order.length;if(combat.index===0&&!state.chase){
        combat.round++;
        result.attacksUsed=combat.attacksUsed={};
        if(combat.defensesUsed){combat.defensesUsed={};result.defensesUsed=combat.defensesUsed;}
        if(combat.roundSeconds!==undefined)Object.assign(result,timedEffect({...state,npcHealth:health},pack,(result.timeMinutes??0)+combat.roundSeconds/60));
        const projected=structuredClone(state);applyReceipt(projected,{...base,result:{...result,playerEffects:effects}});
        const medical=advanceMedicalRound(projected,rng);effects.push(...medical.playerEffects??[]);result.playerUpdates=medical.playerUpdates;result.medicalRound=medical.medicalRound;
        if(effects.length)result.playerEffects=effects;
        if(medical.text!=='这一实际轮次没有新的濒死变化。')result.text+=`\n${medical.text}`;
        if(!combat.order.some(livingBody)){result.combat=null;return;}
      }
      const next=combat.order[combat.index];if(!effectiveAlive(next))continue;
      const skip=combat.skip.indexOf(next);if(skip>=0){combat.skip.splice(skip,1);continue;}
      combat.remaining=next.startsWith('npc:')?npc(next).combat.attacks:1;result.combat=combat;return;
    }
    throw new Error('战斗先攻无法推进');
  };
  if(tool==='combat_cost') {
    exact(args,['key','reason']);if(combat.pending||current!==`pc:${input.actorId}`)throw Error('治疗只能消耗本人当前战斗行动');
    combat.remaining=1;advance();result.text='本次治疗已消耗你的战斗行动。'+(result.text?`\n${result.text}`:'');return base;
  }
  if(tool==='combat_task') {
    const a=exact(args,['key','skill','bonus','difficulty','opponentId','opponentSkill','purpose','reason']);
    if(combat.pending)throw Error('先处理待定防御/抵抗');if(current!==`pc:${input.actorId}`)throw Error('战斗中的非攻击行动只能消耗本人当前行动');
    const skill=str(a.skill);let difficulty:Difficulty;
    if(a.opponentId!==undefined){const id=str(a.opponentId);if(!combat.order.includes(id)||!id.startsWith('npc:')||!effectiveAlive(id))throw Error('阻碍者不是当前有效NPC');difficulty=resistedDifficulty(npcAbility(npc(id),str(a.opponentSkill)));if(a.difficulty!==undefined&&a.difficulty!==difficulty)throw Error('难度必须由NPC真实数值决定');}
    else difficulty=oneOf(a.difficulty,['regular','hard','extreme']);
    str(a.purpose,'实际非攻击行动');const check=resolveCheck(percentile(diceBonus(current,integer(a.bonus??0,-2,2)),rng),skillValue(actor,skill),difficulty);Object.assign(result,check);result.text=`${actor.name} ${skill}：${check.text}。本次非攻击行动已消耗，不附赠攻击或孤注一掷。`;combat.remaining=1;advance();return base;
  }
  if(tool==='combat_act') {
    const a=exact(args,['key','action','npcId','targetId','weapon','defense','bonus','shots','difficulty','reason','maneuver','counterManeuver','mode','attackId','skill','opponentSkill','defenderBonus','purpose','method','ref','sceneId'],'combat_act.args');
    if(a.npcId!==undefined&&current!==`npc:${str(a.npcId,'NPC原ID')}`)throw Error('npcId不是当前行动的NPC，不能替另一名NPC行动');
    if(combat.pending)throw new Error('请等待被攻击的玩家选择防御');
    const action=oneOf(a.action,['attack','wait','move','maneuver','recover','maintain','escape_bite','release_bite','challenge','finish','execute']);
    if(current.startsWith('pc:')&&current!==`pc:${input.actorId}`)throw new Error('还没轮到这名玩家');
    if(action==='move'){
      if(state.chase)throw Error('追逐移动须使用实际路线与行动点');
      if(!effectiveAlive(current))throw Error('失能者不能主动撤离');
      if(current.startsWith('pc:')&&state.offers[String(input.actorId)]?.treatment)throw Error('先处理本次治疗的失败选择');
      if(combat.holds?.some(h=>h.holderId===current||h.targetId===current)||bites.some(b=>`npc:${b.npcId}`===current||`pc:${b.targetUserId}`===current))throw Error('压制或咬住未解除，不能借移动分离或拖走');
      const source=pack.sources.find(s=>s.id===a.ref);
      if(!source||!matchesRuleEvidence(source,ESCAPE_COMBAT_EVIDENCE))throw Error('跨场景脱离须引用已冻结的脱离近身战斗原件；使用当前ruleSources中该原件的实际ID');
      const from=scene(current),to=str(a.sceneId),scenes=[...pack.scenes,...state.extraScenes??[]],origin=scenes.find(s=>s.id===from);
      if(from===to||!scenes.some(s=>s.id===to)||![...origin?.exits??[],...state.connections?.[from]??[]].includes(to))throw Error('战斗移动只支持实际相连的相邻场景，不能传送或跳过中间地点');
      result.relocation={participantId:current,fromSceneId:from,sceneId:to};combat.remaining=1;
      result.text=`${current.startsWith('pc:')?pc(current).name:npcLabel(current)}用本轮行动移至${scenes.find(s=>s.id===to)!.name}；其余交锋与实际追击仍须继续处理。`;
      advance();return base;
    }
    if(action==='challenge'){
      if(!current.startsWith('npc:'))throw Error('NPC发起的非攻击挑战只在NPC自己的回合');const target=pc(str(a.targetId));if(!combat.order.includes(`pc:${target.userId}`)||!effectiveAlive(`pc:${target.userId}`))throw Error('挑战对象不是当前有效PC');
      contact(current,`pc:${target.userId}`);
      const skill=str(a.skill),opponentSkill=str(a.opponentSkill??skill),difficulty=resistedDifficulty(npcAbility(npc(current),opponentSkill)),purpose=str(a.purpose,'实际抵抗情境');
      if(bites.some(b=>b.npcId===npc(current).id))throw Error('咬住期间必须先维持或松口');
      combat.remaining=1;combat.pending={attackerId:current,targetUserId:target.userId,bonus:0,declaredInTurn:input.id,challenge:{skill,opponentSkill,difficulty,bonus:integer(a.defenderBonus??0,-2,2),purpose,cost:'turn'}};result.combat=combat;result.text=`${npcLabel(current)}的动作需要${target.name}本人回应。该动作占用对手本轮，回应后结束其本轮；尚未决定抵抗、让开或行动结果。`;return base;
    }
    if(action==='escape_bite') {
      if(current!==`pc:${input.actorId}`)throw Error('只有当前玩家自己的行动能挣脱咬住');
      const bite=bites.find(b=>b.targetUserId===actor.userId&&(!a.targetId||a.targetId===`npc:${b.npcId}`));if(!bite)throw Error('没有这名对手的咬住状态');
      const own=resolveCheck(percentile(diceBonus(current,0),rng),actor.attributes.str,'regular'),opposed=resolveCheck(percentile(0,rng),bite.strength,'regular');
      const passed=own.passed&&((ranks[own.level]??0)>(ranks[opposed.level]??0)||(ranks[own.level]??0)===(ranks[opposed.level]??0)&&actor.attributes.str>bite.strength);
      if(passed)bites.splice(bites.indexOf(bite),1);result.passed=passed;result.text=`${actor.name}挣脱STR：${own.text}；对方D100=${opposed.roll}（${opposed.level}）；${passed?'成功摆脱咬住':'仍被咬住，未获得免费重试'}。`;advance();return base;
    }
    if(action==='maintain'||action==='release_bite') {
      if(!current.startsWith('npc:'))throw Error('该动作只由当前咬住者执行');const n=npc(current),bite=bites.find(b=>b.npcId===n.id);if(!bite)throw Error('当前NPC没有咬住目标');
      if(action==='release_bite'){bites.splice(bites.indexOf(bite),1);result.text=`${npcLabel(current)}松开咬住的目标。`;}
      else {if(bite.attachedRound>=combat.round)throw Error('本轮刚咬住或已维持，不能额外重复持续伤害');const victim=state.players.find(p=>p.userId===bite.targetUserId)!;const effect=injury(victim,rollFormula(bite.damage,rng),rng);effects.push(effect);bite.attachedRound=combat.round;result.text=`${npcLabel(current)}继续咬住${victim.name}，本轮持续伤害${effect.damage??effect.hpLoss}${effect.conditions.length?`；${effect.conditions.join('、')}`:''}。`;result.playerEffects=effects;}
      combat.remaining=1;advance();return base;
    }
    if(action==='wait') {
      if(current.startsWith('npc:')){if(input.kind!=='world'||input.origin!=='host')throw new Error('NPC 放弃行动需具体裁定，不能跳过敌方回合');result.text=`${npcLabel(current)}本轮没有发动攻击。`;combat.remaining=1;advance();return base;}
      if(combat.penalties)delete combat.penalties[current];
      result.text=`${pc(current).name} 选择暂不攻击。`;combat.remaining=1;advance();return base;
    }
    if(action==='recover') {
      const name=str(a.weapon);if(combat.holds?.some(h=>h.targetId===current))throw new Error('受束缚时不能直接拾回武器');
      if(current.startsWith('pc:')){if(!pc(current).weapons?.some(w=>w.name===name&&w.dropped))throw new Error('没有该掉落武器可拾取');}
      else if(!state.npcDisarmed?.includes(npc(current).id))throw new Error('NPC武器并未掉落');
      result.disarmed=[{participantId:current,weapon:name,dropped:false}];result.text='耗费本次行动拾回已掉落武器。';combat.remaining=1;advance();return base;
    }
    const target=str(a.targetId),declaredBonus=integer(a.bonus??0,-2,2);let maneuverDice=0,bonus=diceBonus(current,declaredBonus);
    if(action==='execute'){
      if(!current.startsWith('npc:')||!target.startsWith('pc:')||!combat.order.includes(target))throw Error('明确致死处置只限当前NPC与本场零HP目标');
      const victim=pc(target),attacker=npc(current);str(a.method,'已审核的具体致死方法',300);if(!pack.sources.some(s=>s.id===a.ref))throw Error('零HP致死处置须有实际规则来源');
      if(victim.hp!==0||victim.conditions.includes('死亡')||victim.armor>0)throw Error('直接致死仅支持零HP、未死亡、无护甲的无力反抗目标；其他情况须实际攻击');
      if(combat.holds?.some(h=>h.targetId===current)||state.npcDisarmed?.includes(attacker.id))throw Error('受制或丢失武器时不能直接完成致死处置');
      if((state.npcLocations?.[attacker.id]??attacker.sceneId)!==victim.sceneId||bites.some(b=>b.npcId===attacker.id&&b.targetUserId!==victim.userId))throw Error('不能隔空或仍咬住另一人时处置目标');
      const profile=attacker.combat.profiles?.find(p=>p.id===(a.attackId??attacker.combat.profiles![0].id));if(attacker.combat.profiles&&!profile)throw Error('未知NPC攻击档案');
      if(bites.some(b=>b.npcId===attacker.id)&&!profile?.attachment)throw Error('咬住期间不能借爪击或其他档案完成处置，须用实际啃咬档案或先松口');
      if(profile){const used=combat.attacksUsed?.[current]?.[profile.id]??0;if(used>=profile.perRound)throw Error(`本轮${profile.id}已用完`);result.attacksUsed=combat.attacksUsed={...combat.attacksUsed,[current]:{...combat.attacksUsed?.[current],[profile.id]:used+1}};}
      else if(attacker.combat.firearm){const ammo=state.npcAmmo?.[attacker.id]??attacker.combat.ammo??0;if(ammo<1||state.npcJammed?.includes(attacker.id))throw Error('枪械缺弹或故障，不能借致死处置绕过资源');result.npcAmmo={...state.npcAmmo,[attacker.id]:ammo-1};}
      effects.push({userId:victim.userId,hpLoss:0,conditions:['死亡']});result.playerEffects=effects;result.text=`${npcLabel(current)}对已无力反抗的${victim.name}实施致命处置；${victim.name}死亡。`;advance();return base;
    }
    if(action==='finish'){
      if(!current.startsWith('npc:')||!target.startsWith('pc:')||!combat.order.includes(target))throw Error('失能目标攻击需要当前NPC及本场PC');
      const victim=pc(target);if(victim.conditions.includes('死亡')||victim.hp>0&&!victim.conditions.some(c=>['昏迷','濒死','疯狂昏厥'].includes(c)))throw Error('目标仍能反应，必须正常声明攻击并等本人防御');
      const attacker=npc(current);contact(current,target);if(bites.some(b=>b.npcId===attacker.id))throw Error('咬住期间须维持或松口');
      const extra=outnumberedBonus(target);bonus=diceBonus(current,declaredBonus+extra);if(extra)result.outnumberedBonus=extra;
      const profile=attacker.combat.profiles?.find(p=>p.id===(a.attackId??attacker.combat.profiles![0].id));if(attacker.combat.profiles&&!profile)throw Error('未知NPC攻击档案');
      if(profile&&state.npcDisarmed?.includes(attacker.id))throw Error('已被缴械，不能借失能目标攻击使用原武器档案');
      if(profile){const used=combat.attacksUsed?.[current]?.[profile.id]??0;if(used>=profile.perRound)throw Error(`本轮${profile.id}已用完`);result.attacksUsed=combat.attacksUsed={...combat.attacksUsed,[current]:{...combat.attacksUsed?.[current],[profile.id]:used+1}};}
      const hit=resolveCheck(percentile(bonus,rng),profile?.skill??attacker.combat.fighting,'regular');
      if(hit.level!=='fumble')effects.push(injury(victim,weaponDamage(profile?.damage??(attacker.combat.firearm||state.npcDisarmed?.includes(attacker.id)?'1d3':attacker.combat.damage),profile?.damageBonus??attacker.combat.damageBonus,profile?.impale??(attacker.combat.firearm||state.npcDisarmed?.includes(attacker.id)?false:attacker.combat.impale),['critical','extreme'].includes(hit.level),rng),rng));
      result.passed=hit.level!=='fumble';result.playerEffects=effects;result.text=`${npcLabel(current)}攻击已无法闪避或反击的${victim.name}：${hit.level==='fumble'?'攻击大失败':`受到${effects[0].damage??effects[0].hpLoss}伤害${effects[0].conditions.length?`；${effects[0].conditions.join('、')}`:''}`}。`;advance();return base;
    }
    if(combat.penalties)delete combat.penalties[current];
    if(!combat.order.includes(target)||!effectiveAlive(target)||target===current)throw new Error('目标不是当前有效战斗参与者');
    const maneuver=action==='maneuver'?parseManeuver(a.maneuver):undefined;
    if(maneuver){validateManeuver(maneuver,current,target,combat,state,pack);maneuverDice=maneuverPenalty(build(current),build(target));bonus=diceBonus(current,declaredBonus-maneuverDice);}
    if(current.startsWith('npc:')) {
      if(!target.startsWith('pc:'))throw new Error('本工具不处理 NPC 之间的战斗');
      const attacker=npc(current);const shots=integer(a.shots??1,1,3),difficulty=oneOf(a.difficulty??'regular',['regular','hard','extreme']);
      if(bites.some(b=>b.npcId===attacker.id))throw Error('NPC正在咬住目标，须维持或实际松口，不能继续用爪击');
      const profile=!maneuver&&!attacker.combat.firearm&&attacker.combat.profiles?attacker.combat.profiles.find(p=>p.id===(a.attackId??attacker.combat.profiles![0].id)):undefined;
      if(!maneuver&&attacker.combat.profiles&&!attacker.combat.firearm&&!profile)throw Error('未知NPC攻击档案');
      if(profile){const used=combat.attacksUsed?.[current]?.[profile.id]??0;if(used>=profile.perRound)throw Error(`本轮${profile.id}已用完，不能用它替代另一种攻击`);result.attacksUsed=combat.attacksUsed={...combat.attacksUsed,[current]:{...combat.attacksUsed?.[current],[profile.id]:used+1}};}
      const firearm=!maneuver&&oneOf(a.mode??(attacker.combat.firearm?'firearm':'melee'),['firearm','melee'])==='firearm';
      if(!firearm)contact(current,target);
      if(firearm){if(!attacker.combat.firearm||state.npcDisarmed?.includes(attacker.id)||shots>(attacker.combat.maxShots??1)||(state.npcAmmo?.[attacker.id]??attacker.combat.ammo??0)<shots||state.npcJammed?.includes(attacker.id))throw new Error('NPC射速、弹药、缴械或卡壳状态不允许该射击');combat.remaining=1;}
      const extra=firearm?0:outnumberedBonus(target);if(!firearm)bonus=diceBonus(current,declaredBonus+extra-maneuverDice);if(extra)result.outnumberedBonus=extra;
      combat.pending={attackerId:current,targetUserId:pc(target).userId,bonus,...(extra?{outnumbered:true}:{}),declaredInTurn:input.id,...(firearm?{firearm:true,shots,difficulty}:{}),...(maneuver?{maneuver}:{}),...(profile?{attackId:profile.id}:{})};result.combat=combat;
      result.text=`${npcLabel(current)} 正在向${pc(target).name}${firearm?'瞄准开火，目标可选择扑向掩体或保持当前动作（不能用近战反击子弹）':maneuver?'发动战技，可选择闪避、反击或有明确目标的战技回击':'发起攻击，目标可描述闪避或近战反击'}。${extra?'目标本轮已有相应防御，本次近战攻击获1枚奖励骰。':''}等待该玩家自行选择，尚未掷骰或结算伤害。`;return base;
    }
    if(!target.startsWith('npc:'))throw new Error('本工具不处理 PC 互斗');
    const defender=npc(target);const weapon=pcWeapon(actor,str(a.weapon));
    if(!weapon.firearm)contact(current,target);
    if(maneuver&&weapon.firearm)throw new Error('近战战技不能使用射击技能');
    skillValue(actor,weapon.skill);if(!/^-[12]$/.test(actor.damageBonus??'0'))validateFormula(actor.damageBonus??'0');
    const defense=oneOf(a.defense,weapon.firearm?['none','dive'] as const:['dodge','fight_back','maneuver'] as const);
    if(defense==='fight_back'&&bites.some(b=>b.npcId===defender.id))throw Error('NPC仍在咬住，不能用默认爪击反击追加伤害；须先实际松口，或选择合法的防御');
    const counter=defense==='maneuver'?parseManeuver(a.counterManeuver):undefined;
    if(counter){validateManeuver(counter,target,current,combat,state,pack);maneuverPenalty(build(target),build(current));}
    const logs:string[]=[];let damage=0;
    if(weapon.firearm) {
      const shots=a.shots===undefined?1:integer(a.shots,1,3);
      if(shots>(weapon.maxShots??1))throw new Error('超过角色卡记录的单轮射速');
      if(weapon.jammed)throw new Error('该武器已卡壳，需要按规则处理排障，不能继续射击');
      if(weapon.ammo===null||weapon.ammo<shots)throw new Error('弹药未明确记录或不足');
      let divePenalty=0;
      if(defense==='dive') {
        const dive=resolveCheck(percentile(0,rng),defender.combat.dodge,'regular');logs.push(`扑向掩体 ${dive.text}`);if(dive.passed)divePenalty=1;
        if(!combat.skip.includes(target))combat.skip.push(target);
      }
      const dice=Math.max(-2,Math.min(2,bonus-(shots>1?1:0)-divePenalty));
      let used=0;let jammed=false;
      for(let i=0;i<shots;i++) {
        const hit=resolveCheck(percentile(dice,rng),skillValue(actor,weapon.skill),oneOf(a.difficulty??'regular',['regular','hard','extreme']));logs.push(`射击 ${hit.text}`);
        used++;
        if(hit.roll>=(weapon.malfunction??100)){jammed=true;logs.push('武器卡壳，停止后续射击');break;}
        if(hit.passed)damage+=npcDamage(weaponDamage(weapon.damage,'0',weapon.impale,['extreme','critical'].includes(hit.level),rng),defender,weapon.impale,true);
      }
      result.ammoUsed={userId:actor.userId,weapon:weapon.name,count:used,...(jammed?{jammed:true}:{})};
    } else {
      const extra=outnumberedBonus(target);bonus=diceBonus(current,declaredBonus+extra-maneuverDice);if(extra){result.outnumberedBonus=extra;logs.push('目标本轮已有相应防御，本次近战攻击获1枚奖励骰');}recordDefense(target);
      const attack=resolveCheck(percentile(bonus,rng),skillValue(actor,weapon.skill),'regular');
      const defend=resolveCheck(percentile(diceBonus(target,counter?-maneuverPenalty(build(target),build(current)):0),rng),defense==='dodge'?defender.combat.dodge:defender.combat.fighting,'regular');
      const winner=meleeWinner(attack.level,defend.level,defense as 'dodge'|'fight_back');logs.push(`攻击 ${attack.text}`,`${defense} ${defend.text}`);
      if(winner==='attacker'){if(maneuver)logs.push(applyManeuver(maneuver,current,target,combat,result));else damage=npcDamage(weaponDamage(weapon.damage,actor.damageBonus??'0',weapon.impale,['extreme','critical'].includes(attack.level),rng),defender,weapon.impale);}
      if(winner==='defender'&&counter)logs.push(applyManeuver(counter,target,current,combat,result));
      else if(winner==='defender'&&defense==='fight_back')effects.push(injury(actor,weaponDamage(defender.combat.firearm||state.npcDisarmed?.includes(defender.id)?'1d3':defender.combat.damage,defender.combat.damageBonus,defender.combat.firearm?false:defender.combat.impale,false,rng),rng));
    }
    health[defender.id]=Math.max(0,(health[defender.id]??defender.combat.hp)-damage);
    result.text=`${actor.name} → ${npcLabel(target)}：${logs.join('；')}；对手受到 ${damage} 伤害${effects.length?`；${actor.name} 受到 ${effects[0].damage??effects[0].hpLoss} 伤害`:''}。`;
    result.playerEffects=effects;result.npcHealth=health;advance();return base;
  }
  if(tool==='combat_defend') {
    const a=exact(args,['key','defense','weapon','reason','maneuver']);
    const pending=combat.pending;
    if(!pending||pending.targetUserId!==input.actorId)throw new Error('没有等待这名玩家选择的防御');
    if(pending.declaredInTurn===input.id)throw new Error('必须等玩家看到攻击后，在后续输入中自行选择防御');
    if(!pending.firearm)contact(pending.attackerId,`pc:${input.actorId}`);
    const attacker=npc(pending.attackerId);
    if(pending.challenge){const defense=oneOf(a.defense,['resist','yield']);
      if(defense==='yield'){result.passed=false;result.text=`${actor.name}自行选择不再抵抗，对方动作未被阻止。`;}
      else {const c=pending.challenge,check=resolveCheck(percentile(diceBonus(`pc:${actor.userId}`,c.bonus),rng),skillValue(actor,c.skill),c.difficulty);Object.assign(result,check);result.text=`${actor.name} ${c.skill}：${check.text}；${check.passed?'本次成功阻止对方动作':'本次未能阻止对方动作'}。`;}
      if(pending.challenge.cost==='turn')advance();
      else { // Preserve the explicitly approved residual allowance of pre-v1 challenges.
        combat.pending=null;result.combat=combat;result.text+='对方这轮仍能行动。';
      }
      return base;
    }
    const profile=pending.attackId?attacker.combat.profiles?.find(p=>p.id===pending.attackId):undefined;
    if(pending.attackId&&!profile)throw Error('已声明的攻击档案缺失，不得换成其他伤害');
    if(pending.firearm) {
      const defense=oneOf(a.defense,['dive','none']);let divePenalty=0;const logs:string[]=[];
      if(defense==='dive'){const dodge=resolveCheck(percentile(diceBonus(`pc:${actor.userId}`,0),rng),skillValue(actor,'闪避'),'regular');if(dodge.passed)divePenalty=1;logs.push(`扑向掩体 ${dodge.text}`);if(!combat.skip.includes(`pc:${actor.userId}`))combat.skip.push(`pc:${actor.userId}`);}
      let used=0,jammed=false;const victim=structuredClone(actor);const shots=pending.shots??1;
      for(let i=0;i<shots;i++) {
        const hit=resolveCheck(percentile(Math.max(-2,pending.bonus-divePenalty-(shots>1?1:0)),rng),attacker.combat.firearmSkill!,pending.difficulty??'regular');used++;logs.push(`射击 ${hit.text}`);
        if(hit.roll>=(attacker.combat.malfunction??100)){jammed=true;logs.push('枪械卡壳，后续射击停止');break;}
        if(hit.passed){const effect=injury(victim,weaponDamage(attacker.combat.damage,'0',attacker.combat.impale,['extreme','critical'].includes(hit.level),rng),rng);effects.push(effect);victim.hp-=effect.hpLoss;victim.conditions=[...new Set([...victim.conditions,...effect.conditions])];}
        if(victim.conditions.includes('死亡'))break;
      }
      result.npcAmmo={...state.npcAmmo,[attacker.id]:(state.npcAmmo?.[attacker.id]??attacker.combat.ammo!)-used};result.npcJammed=[...new Set([...state.npcJammed??[],...(jammed?[attacker.id]:[])])];
      result.text=`${npcLabel(pending.attackerId)}向${actor.name}开火：${logs.join('；')}；受到${effects.reduce((sum,e)=>sum+(e.damage??e.hpLoss),0)}伤害${effects.flatMap(e=>e.conditions).length?`；${[...new Set(effects.flatMap(e=>e.conditions))].join('、')}`:''}。`;result.playerEffects=effects;advance();return base;
    }
    const defense=oneOf(a.defense,['dodge','fight_back','maneuver']);
    const weapon=pcWeapon(actor,defense==='dodge'?'unarmed':String(a.weapon??'unarmed'));if(defense==='fight_back'&&weapon.firearm)throw new Error('不能用枪械射击技能作近战反击');
    const counter=defense==='maneuver'?parseManeuver(a.maneuver):undefined;
    if(counter){if(weapon.firearm)throw new Error('战技回击不能使用射击技能');validateManeuver(counter,`pc:${actor.userId}`,pending.attackerId,combat,state,pack);maneuverPenalty(build(`pc:${actor.userId}`),build(pending.attackerId));}
    const defenseValue=defense==='dodge'?skillValue(actor,'闪避'):skillValue(actor,weapon.skill);
    recordDefense(`pc:${actor.userId}`);if(pending.outnumbered)result.outnumberedBonus=1;
    if(!/^-[12]$/.test(actor.damageBonus??'0'))validateFormula(actor.damageBonus??'0');
    const attack=resolveCheck(percentile(pending.bonus,rng),profile?.skill??attacker.combat.fighting,'regular');
    const defend=resolveCheck(percentile(diceBonus(`pc:${actor.userId}`,counter?-maneuverPenalty(build(`pc:${actor.userId}`),build(pending.attackerId)):0),rng),defenseValue,'regular');
    const winner=meleeWinner(attack.level,defend.level,defense==='dodge'?'dodge':'fight_back');
    result.combatOutcome=winner==='attacker'?'hit':winner==='defender'&&defense!=='dodge'?'counter':'avoided';
    let damage=0;
    let maneuverText='';
    if(winner==='attacker'){if(pending.maneuver)maneuverText=applyManeuver(pending.maneuver,pending.attackerId,`pc:${actor.userId}`,combat,result);else {effects.push(injury(actor,weaponDamage(attacker.combat.firearm||state.npcDisarmed?.includes(attacker.id)?'1d3':profile?.damage??attacker.combat.damage,profile?.damageBonus??attacker.combat.damageBonus,attacker.combat.firearm?false:profile?.impale??attacker.combat.impale,['extreme','critical'].includes(attack.level),rng),rng));if(profile?.attachment&&!bites.some(b=>b.npcId===attacker.id)){bites.push({npcId:attacker.id,targetUserId:actor.userId,strength:profile.attachment.strength,damage:profile.attachment.damage,attachedRound:combat.round});combat.remaining=1;maneuverText='咬住未放；之后每个实际轮次维持咬伤，目标可在自己的行动进行STR对抗挣脱';}}}
    if(winner==='defender'&&counter)maneuverText=applyManeuver(counter,`pc:${actor.userId}`,pending.attackerId,combat,result);
    else if(winner==='defender'&&defense==='fight_back')damage=npcDamage(weaponDamage(weapon.damage,actor.damageBonus??'0',weapon.impale,false,rng),attacker,weapon.impale);
    health[attacker.id]=Math.max(0,(health[attacker.id]??attacker.combat.hp)-damage);
    result.text=`${npcLabel(pending.attackerId)} 攻击 ${attack.text}；${actor.name} ${defense} ${defend.text}；${actor.name} 受到 ${effects[0]?.damage??effects[0]?.hpLoss??0} 伤害，对手受到 ${damage} 伤害${maneuverText?`；${maneuverText}`:''}。`;
    result.playerEffects=effects;result.npcHealth=health;advance();return base;
  }
  throw new Error('未知战斗工具');
}
