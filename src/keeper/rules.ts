import { randomInt } from 'crypto';
import { CheckResolver } from '../rules/coc7/CheckResolver';
import { getSkillDisplayName, normalizeSkillToken } from '../shared/coc7/skillNames';
import type { Character } from '../shared/types/Character';
import type { CheckRequest, Difficulty, KeeperInput, KeeperPC, KeeperState, ScenarioPack, ToolReceipt } from './types';
import { bool, exact, integer, oneOf, str } from './validation';
import { combatReceipt } from './combat';
import { chaseReceipt } from './chase';
import { advancedReceipt, finishTreatment } from './advanced';
import { advanceTime } from './time';

export type Random = (min: number, max: number) => number;
export const secureRandom: Random = (min,max)=>randomInt(min,max+1);
export function percentile(bonus = 0, rng: Random = secureRandom): number {
  integer(bonus,-2,2,'奖惩骰');
  if(!bonus)return rng(1,100);
  const units=rng(0,9);
  // 00 is 100: select complete percentile candidates, not the smallest raw tens die.
  const values=Array.from({length:Math.abs(bonus)+1},()=>rng(0,9)*10+units||100);
  return bonus>0?Math.min(...values):Math.max(...values);
}
export function threshold(target: number, difficulty: Difficulty): number {
  return Math.floor(target/(difficulty==='extreme'?5:difficulty==='hard'?2:1));
}
export function resolveCheck(value: number, target: number, difficulty: Difficulty) {
  const result=new CheckResolver().resolve(integer(value,1,100),integer(target,0,999));
  const passed=!result.isFumble && (result.isCritical || value<=threshold(target,difficulty));
  const levels={critical:'大成功',extreme:'极难成功',hard:'困难成功',regular:'常规成功',failure:'失败',fumble:'大失败'} as const;
  const required={regular:'常规',hard:'困难',extreme:'极难'} as const;
  const grade=levels[result.successLevel],outcome=passed||result.successLevel==='failure'||result.isFumble?grade:`失败（只达到${grade}）`;
  return {roll:value,target,level:result.successLevel,passed,text:`D100=${value}/${target}（要求${required[difficulty]}，阈值 ${threshold(target,difficulty)}）：${outcome}`};
}
function parseFormula(expression:string):{constant:number}|{count:number;sides:number;modifier:number} {
  const expr=str(expression,'骰子公式',32).toLowerCase().replace(/^\+/,'');
  if(/^\d{1,3}$/.test(expr))return {constant:integer(Number(expr),0,100)};
  const match=/^(\d{1,2})?d(\d{1,3})([+-]\d{1,2})?$/.exec(expr);
  if(!match)throw new Error('公式只允许常数或 NdM±K');
  const count=integer(Number(match[1]??1),1,10); const sides=integer(Number(match[2]),2,100);
  return {count,sides,modifier:Number(match[3]??0)};
}
export function validateFormula(expression:string):void {parseFormula(expression);}
export function rollFormula(expression: string, rng: Random=secureRandom, maximize=false): number {
  const parsed=parseFormula(expression);
  if('constant' in parsed)return parsed.constant;
  return Math.max(0,Array.from({length:parsed.count},()=>maximize?parsed.sides:rng(1,parsed.sides)).reduce((a,b)=>a+b,0)+parsed.modifier);
}
export function snapshotPC(character: Character, sceneId: string): KeeperPC {
  const hpMax=Math.floor((character.attributes.con+character.attributes.siz)/10);
  if(!Number.isFinite(hpMax)||hpMax<1||character.derived.hp<1)throw new Error(`${character.name} 的生命/属性未完成，请先补齐角色卡`);
  for(const [name,value] of Object.entries(character.attributes))integer(value,0,999,`${character.name}.${name}`);
  for(const [name,value] of Object.entries(character.skills))integer(value,0,999,`${character.name}.${name}`);
  integer(character.derived.san,0,99,'SAN'); integer(character.derived.luck,0,999,'幸运');
  const sum=character.attributes.str+character.attributes.siz;
  const damageBonus=sum<=64?'-2':sum<=84?'-1':sum<=124?'0':sum<=164?'1d4':sum<=204?'1d6':`${Math.floor((sum-205)/80)+2}d6`;
  return {userId:character.playerId,characterId:character.id,name:character.name,sceneId,attributes:{...character.attributes},skills:{...character.skills},hp:Math.min(character.derived.hp,hpMax),hpMax,san:character.derived.san,sanDayStart:character.derived.san,sanDayLoss:0,luck:character.derived.luck,mp:character.derived.mp,armor:integer(Number(character.armor?.armorValue)||0,0,100,'护甲'),conditions:[],inventory:(character.inventory??[]).map(i=>i.name),damageBonus,mov:integer(character.derived.mov,0,100,'MOV'),build:integer(character.derived.build,-2,30,'体格'),weapons:(character.weapons??[]).map(w=>({name:w.name,skill:w.skill,damage:w.damage,firearm:w.type==='射击'||w.skill.includes('射击')||w.skill.startsWith('shoot'),impale:!!w.impale,ammo:w.ammo&&/^\d{1,3}$/.test(w.ammo)?Number(w.ammo):null,maxShots:Number.isSafeInteger(w.rof)&&w.rof!>=1?Math.min(w.rof!,3):1,malfunction:w.malfunction&&/^\d{1,3}$/.test(w.malfunction)?integer(Number(w.malfunction)||100,1,100):100}))};
}
const ATTRS:Record<string,string>={力量:'str',体质:'con',体型:'siz',敏捷:'dex',外貌:'app',智力:'int',灵感:'int',意志:'pow',教育:'edu',知识:'edu'};
const SKILL_EQUIVALENTS:Record<string,string>={格斗:'格斗斗殴',斗殴:'格斗斗殴',图书馆:'图书馆使用',侦察:'侦查',手枪:'射击手枪',取悦:'魅惑'};
function skillToken(value:string):string {
  const token=normalizeSkillToken(getSkillDisplayName(value));return SKILL_EQUIVALENTS[token]??token;
}
export function skillValue(pc: KeeperPC, skill: string): number {
  const attr=ATTRS[skill]??skill.toLowerCase();
  if(Object.hasOwn(pc.attributes,attr))return pc.attributes[attr];
  if(['幸运','luck'].includes(skill.toLowerCase()))return pc.luck;
  if(Object.hasOwn(pc.skills,skill))return pc.skills[skill];
  const token=skillToken(skill);
  const matches=Object.keys(pc.skills).filter(k=>skillToken(k)===token);
  if(matches.length===1)return pc.skills[matches[0]];
  if(token==='闪避')return Math.floor(pc.attributes.dex/2);
  if(token==='母语')return pc.attributes.edu;
  throw new Error(`角色卡没有唯一的技能「${skill}」，请查卡或向玩家澄清`);
}
export function parseCheck(args: Record<string,unknown>): CheckRequest {
  const a=exact(args,['key','skill','difficulty','bonus','purpose','success','failure','pushFailure','category'],'check');
  return {key:str(a.key,'key',80),skill:str(a.skill,'skill',80),difficulty:oneOf(a.difficulty,['regular','hard','extreme']),bonus:integer(a.bonus,-2,2),purpose:str(a.purpose,'purpose',500),success:str(a.success,'success',300),failure:str(a.failure,'failure',300),pushFailure:str(a.pushFailure,'pushFailure',300),category:oneOf(a.category,['skill','combat','luck'])};
}
export function validatePlayerChoice(state:KeeperState,input:Pick<KeeperInput,'actorId'|'kind'|'text'>):void {
  if(!['push','luck','accept'].includes(input.kind))return;
  const pc=state.players.find(p=>p.userId===input.actorId);const offer=state.offers[String(input.actorId)];
  if(!pc||!offer)throw new Error('没有等待你选择的失败技能检定。');
  if(['push','luck'].includes(input.kind)) {
    if(pc.conditions.some(c=>['死亡','昏迷','濒死','永久疯狂','疯狂昏厥'].includes(c)))throw new Error('调查员当前无法继续尝试；可接受原结果。');
    if(offer.subjectClueIds?.some(id=>state.clueStatus?.[id]&&state.clueStatus[id]!=='available'))throw new Error('原目标已损毁或不可接触，不能沿用旧检定取得；可接受原结果再另行行动。');
    if(offer.treatment){const patient=state.players.find(p=>p.userId===offer.treatment!.targetId);if(!patient||patient.conditions.includes('死亡')||patient.wound?.id!==offer.treatment.woundId)throw new Error('患者已死亡或伤口已变化，不能用旧治疗选择挽回；可接受原失败。');}
  }
  if(input.kind==='push'){
    if((state.combat||state.chase)&&offer.treatment)throw Error('战斗/追逐中不能在这次治疗行动内追加孤注一掷；可接受失败或使用即时幸运');
    str(input.text,'新的孤注一掷方法',8000);
  }
  if(input.kind==='luck') {
    if(offer.atSequence!==undefined&&offer.atSequence!==(state.ruleSequence??0))throw new Error('已有后续规则结算，使用幸运的即时窗口已过；仍可按当前情况接受失败或提出新方法。');
    const points=integer(Number(input.text),1,999,'幸运点');
    if(points>pc.luck)throw new Error('幸运余额不足。');
    if(new CheckResolver().resolve(offer.roll,offer.target).isFumble)throw new Error('大失败不能通过幸运改写。');
    const adjusted=offer.roll-points;
    if(adjusted<=1)throw new Error('不能通过消耗幸运购买大成功。');
    if(adjusted>threshold(offer.target,offer.difficulty))throw new Error(`这次至少需要 ${offer.roll-threshold(offer.target,offer.difficulty)} 点幸运才能达到难度。`);
  }
}

export function makeRuleReceipt(tool: string, args: Record<string,unknown>, state: KeeperState, input: KeeperInput, pack: ScenarioPack, rng:Random=secureRandom): ToolReceipt {
  const pc=state.players.find(p=>p.userId===input.actorId);
  if(!pc)throw new Error('不是本团玩家');
  const key=str(args.key,'key',80);
  const base={id:`${input.id}:${key}`,key,tool,args};
  if(tool==='npc_check') {
    const a=exact(args,['key','npcId','skill','difficulty','bonus','reason']);str(a.reason,'NPC检定原因');
    const npc=pack.npcs.find(n=>n.id===a.npcId),skill=str(a.skill,'NPC技能');const value=npc?.skills?.[skill]??npc?.chase?.skills[skill];if(value===undefined)throw new Error('NPC没有来源明确的该技能，不能捏造成功率');
    const result=resolveCheck(percentile(integer(a.bonus,-2,2),rng),value,oneOf(a.difficulty,['regular','hard','extreme']));
    return {...base,result:{...result,userId:pc.userId,text:''}};
  }
  if(tool.startsWith('medical_')||tool==='insanity_bout')return advancedReceipt(tool,args,state,input,pack,rng);
  if(tool.startsWith('combat_'))return combatReceipt(tool,args,state,input,pack,rng);
  if(tool==='chase_cost')throw new Error('未知规则工具：追逐行动费用只能由宿主子回执生成');
  if(tool.startsWith('chase_'))return chaseReceipt(tool,args,state,input,pack,rng);
  if(tool==='check') {
    if(state.offers[String(pc.userId)])throw new Error('先处理上一次失败：接受结果、孤注一掷或使用幸运');
    if(pc.conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥'].includes(c)))throw new Error('角色当前无法进行该检定');
    const a=parseCheck(args);
    if(state.chase||state.combat&&a.category==='combat')throw new Error('战斗/追逐中的行动请使用对应专用工具');
    const isLuck=['幸运','luck'].includes(a.skill.toLowerCase());
    if(isLuck!==(a.category==='luck'))throw new Error('幸运检定类别不一致');
    const target=skillValue(pc,a.skill);
    const result=resolveCheck(percentile(a.bonus,rng),target,a.difficulty);
    const pending=!result.passed&&a.category==='skill'?{receiptId:base.id,skill:a.skill,target,difficulty:a.difficulty,bonus:a.bonus,roll:result.roll,purpose:a.purpose,success:a.success,failure:a.failure,pushFailure:a.pushFailure}:undefined;
    return {...base,result:{...result,userId:pc.userId,text:`${pc.name} ${a.skill}：${result.text}\n风险：${a.failure}`,pending}};
  }
  if(tool==='resolve_failure') {
    if(state.chase&&!state.offers[String(pc.userId)]?.treatment)throw new Error('追逐中不能使用孤注一掷或旧失败选择');
    const a=exact(args,['key','choice','method','points']);
    const offer=state.offers[String(pc.userId)];
    if(!offer)throw new Error('没有等待处理的失败检定');
    const choice=oneOf(a.choice,['accept','push','luck']);
    validatePlayerChoice(state,input);
    if(choice==='push') {
      if(input.kind!=='push')throw new Error('孤注一掷需要玩家使用 .trpg push 明确选择');
      const method=str(a.method,'新的孤注一掷方法');
      if(method!==input.text.trim())throw new Error('必须使用玩家声明的新方法');
      const result=resolveCheck(percentile(offer.bonus,rng),offer.target,offer.difficulty);
      const outcome={...result,userId:pc.userId,clearOffer:true,text:`${pc.name} 孤注一掷（${method}）：${result.text}\n${result.passed?offer.success:offer.pushFailure}`};
      return {...base,result:offer.treatment?finishTreatment(state,offer.treatment,outcome,'push',pack,rng,input):outcome};
    }
    if(choice==='luck') {
      if(input.kind!=='luck')throw new Error('消耗幸运需要玩家明确选择');
      const points=integer(a.points,1,999,'幸运点');
      if(String(points)!==input.text.trim()||points>pc.luck)throw new Error('幸运支出与玩家选择不一致或余额不足');
      if(new CheckResolver().resolve(offer.roll,offer.target).isFumble)throw new Error('大失败不能通过幸运改写');
      const adjusted=offer.roll-points;
      if(adjusted<=1 || adjusted>threshold(offer.target,offer.difficulty))throw new Error('该支出不能达到本次难度，或试图购买大成功');
      const result=resolveCheck(adjusted,offer.target,offer.difficulty);
      const outcome={...result,userId:pc.userId,luckSpent:points,clearOffer:true,text:`${pc.name} 使用 ${points} 幸运，原骰 ${offer.roll} → ${adjusted}：${result.text}\n${offer.success}`};
      return {...base,result:offer.treatment?finishTreatment(state,offer.treatment,outcome,'luck',pack,rng,input):outcome};
    }
    if(!['accept','action'].includes(input.kind))throw new Error('当前输入没有选择接受失败');
    const outcome={userId:pc.userId,passed:false,clearOffer:true,text:`接受失败：${offer.failure}`};
    return {...base,result:offer.treatment&&(state.combat||state.chase)?finishTreatment(state,offer.treatment,outcome,'accept',pack,rng,input):outcome};
  }
  const sourced=()=>{
    const ref=str(args.ref,'来源');
    if(!pack.sources.some(s=>s.id===ref))throw new Error('规则效果缺少有效剧本来源');
    str(args.reason,'虚构世界中的触发原因');
  };
  if(tool==='sanity') {
    const a=exact(args,['key','successLoss','failureLoss','ref','reason','exposure']);
    sourced();
    const exposure=`${pc.userId}:${str(a.exposure,'恐怖来源',100)}`;
    if(state.sanityExposures.includes(exposure))throw new Error('同一恐怖事件已做过理智检定');
    validateFormula(str(a.successLoss));validateFormula(str(a.failureLoss));
    if(pc.insanity?.remainingRounds)return {...base,result:{userId:pc.userId,sanLoss:0,exposure,text:`${pc.name}正在疯狂发作，同期不再损失SAN；原有疯狂和实际危险仍在。`}};
    const result=resolveCheck(percentile(0,rng),pc.san,'regular');
    const loss=Math.min(pc.san,rollFormula(str(result.passed?a.successLoss:a.failureLoss),rng,result.level==='fumble'));
    const conditions:string[]=[];
    let comprehension='';
    if(loss>=5) {
      const intRoll=percentile(0,rng); comprehension=`；INT ${intRoll}/${pc.attributes.int}`;
      if(intRoll<=pc.attributes.int)conditions.push('临时疯狂：需要处理疯狂发作');
    }
    if(pc.sanDayStart>0 && pc.sanDayLoss+loss>=Math.ceil(pc.sanDayStart/5))conditions.push('不定性疯狂：需要处理疯狂发作');
    if(loss>0&&pc.insanity&&(pc.insanity.temporaryUntil===null||state.elapsedMinutes<pc.insanity.temporaryUntil))conditions.push(pc.insanity.temporaryUntil===null?'不定性疯狂：需要处理疯狂发作':'临时疯狂：需要处理疯狂发作');
    if(pc.san-loss===0)conditions.push('永久疯狂');
    return {...base,result:{...result,userId:pc.userId,sanLoss:loss,exposure,conditions,text:`${pc.name} SAN ${result.text}，损失 ${loss}，剩余 ${pc.san-loss}${comprehension}${conditions.length?`；${conditions.join('；')}`:''}`}};
  }
  if(tool==='harm') {
    if(state.combat)throw new Error('战斗伤害由战斗工具按命中与防御计算，不能旁路扣血');
    if(state.chase)throw new Error('追逐伤害由专用工具按命中、防御或已冻结险境计算，不能旁路扣血');
    const a=exact(args,['key','formula','ignoreArmor','ref','reason']); sourced();
    bool(a.ignoreArmor);
    const rolled=rollFormula(str(a.formula),rng);
    const loss=Math.max(0,rolled-(bool(a.ignoreArmor)?0:pc.armor));
    const conditions:string[]=[];
    if(loss>=pc.hpMax)conditions.push('死亡');
    else if(pc.hp>0) {
      const major=loss>=pc.hpMax/2;
      if(major) {conditions.push('重伤');if(percentile(0,rng)>pc.attributes.con)conditions.push('昏迷');}
      if(pc.hp-loss<=0)conditions.push(major||pc.conditions.includes('重伤')?'濒死':'昏迷');
    }
    return {...base,result:{userId:pc.userId,hpLoss:Math.min(pc.hp,loss),conditions,text:`${pc.name} 伤害 ${rolled}，护甲抵消 ${bool(a.ignoreArmor)?0:pc.armor}，HP ${pc.hp} → ${Math.max(0,pc.hp-loss)}${conditions.length?`；${conditions.join('；')}`:''}`}};
  }
  throw new Error('未知规则工具');
}

/** Apply only server-issued receipts, once, to the staged copy. */
export function applyReceipt(state: KeeperState, receipt: ToolReceipt): void {
  const r=receipt.result; const pc=state.players.find(p=>p.userId===r.userId);
  if(!pc)throw new Error('回执玩家不在团内');
  if(r.timeMinutes)advanceTime(state,r.timeMinutes);
  if(r.clocks)state.clocks={...r.clocks};
  if(r.clockMinutes)state.clockMinutes={...r.clockMinutes};
  if(r.medicalRound!==undefined)state.medicalRound=r.medicalRound;
  const wound=(target:KeeperPC,loss:number)=>{if(loss>0)target.wound={id:`${receipt.id}:${target.userId}`,atMinute:state.elapsedMinutes,firstAidAttempted:false,firstAidSuccess:false,medicineSuccess:false,...(target.conditions.includes('濒死')?{dyingAfterRound:(state.medicalRound??0)+2}:{})};};
  if(!['prepare_action','combat_cost','chase_cost'].includes(receipt.tool))state.ruleSequence=(state.ruleSequence??0)+1;
  if(r.pending)state.offers[String(pc.userId)]={...structuredClone(r.pending),atSequence:state.ruleSequence??0};
  if(r.clearOffer)delete state.offers[String(pc.userId)];
  if(r.hpLoss!==undefined)pc.hp=Math.max(0,pc.hp-r.hpLoss);
  if(r.sanLoss!==undefined){pc.san-=r.sanLoss;pc.sanDayLoss+=r.sanLoss;}
  if(r.luckSpent!==undefined)pc.luck-=r.luckSpent;
  if(r.exposure)state.sanityExposures.push(r.exposure);
  pc.conditions=[...new Set([...pc.conditions,...r.conditions??[]])];
  if(r.hpLoss!==undefined)wound(pc,r.hpLoss);
  if(r.combat!==undefined)state.combat=structuredClone(r.combat);
  if(r.chase!==undefined)state.chase=structuredClone(r.chase);
  if(r.npcHealth)state.npcHealth={...r.npcHealth};
  if(r.npcRegeneration)state.npcRegeneration={...r.npcRegeneration};
  if(r.npcAmmo)state.npcAmmo={...r.npcAmmo};
  if(r.npcJammed)state.npcJammed=[...r.npcJammed];
  if(r.bites)state.bites=structuredClone(r.bites);
  if(r.relocation){const m=r.relocation;
    if(m.participantId.startsWith('pc:')){const mover=state.players.find(p=>`pc:${p.userId}`===m.participantId);if(!mover||mover.sceneId!==m.fromSceneId)throw Error('移动回执与PC原位置不符');mover.sceneId=m.sceneId;}
    else {const id=m.participantId.slice(4);state.npcLocations={...state.npcLocations,[id]:m.sceneId};}
  }
  if(r.vehicleBuild)state.vehicleBuild={...state.vehicleBuild,...r.vehicleBuild};
  for(const disarm of r.disarmed??[]) {
    if(disarm.participantId.startsWith('npc:')){const id=disarm.participantId.slice(4);state.npcDisarmed=[...new Set([...(state.npcDisarmed??[]).filter(n=>n!==id),...(disarm.dropped?[id]:[])])];}
    else {const weapon=state.players.find(p=>`pc:${p.userId}`===disarm.participantId)?.weapons?.find(w=>w.name===disarm.weapon);if(!weapon)throw new Error('缴械回执武器不存在');weapon.dropped=disarm.dropped;}
  }
  for(const effect of r.playerEffects??[]) {
    const target=state.players.find(p=>p.userId===effect.userId);
    if(!target)throw new Error('战斗效果对象不在团内');
    target.hp=Math.max(0,target.hp-effect.hpLoss);target.conditions=[...new Set([...target.conditions,...effect.conditions])];
    wound(target,effect.hpLoss);
  }
  for(const update of r.playerUpdates??[]) {
    const target=state.players.find(p=>p.userId===update.userId);if(!target)throw new Error('规则更新对象不存在');
    if(target.conditions.includes('死亡')&&update.hpGain)throw new Error('不能治疗复活死亡角色');
    if(update.hpGain!==undefined)target.hp=Math.min(target.hpMax,target.hp+update.hpGain);
    if(update.removeConditions)target.conditions=target.conditions.filter(c=>!update.removeConditions!.includes(c));
    if(update.wound)target.wound=structuredClone(update.wound);
    if(update.insanity)target.insanity=structuredClone(update.insanity);
  }
  if(r.ammoUsed) {
    const owner=state.players.find(p=>p.userId===r.ammoUsed!.userId);
    const weapon=owner?.weapons?.find(w=>w.name===r.ammoUsed!.weapon);
    if(!weapon||weapon.ammo===null||weapon.ammo<r.ammoUsed.count)throw new Error('弹药回执与卡不一致');
    weapon.ammo-=r.ammoUsed.count;
    if(r.ammoUsed.jammed)weapon.jammed=true;
  }
  if(r.after)applyReceipt(state,r.after);
}
