import type { CheckOffer, KeeperInput, KeeperState, ScenarioPack, ToolReceipt } from './types';
import { applyReceipt, percentile, resolveCheck, rollFormula, skillValue, type Random } from './rules';
import { combatReceipt } from './combat';
import { chaseReceipt } from './chase';
import { heldRescue } from './chase-rescue';
import { physicallyIncapacitated } from './aftermath';
import { exact, integer, oneOf, str } from './validation';
import { clockTime,regenerateNPCs } from './time';

type Result=ToolReceipt['result'];
const BOUTS=['失忆','假性残疾','暴力倾向','偏执','人际依赖','昏厥','逃避行为','竭嘶底里','恐惧','狂躁'];
export function timedEffect(state:KeeperState,pack:ScenarioPack,minutes:number):Pick<Result,'timeMinutes'|'clocks'|'clockMinutes'|'npcHealth'|'npcRegeneration'> {
  return {timeMinutes:minutes,...clockTime(state,pack,minutes),...regenerateNPCs(state,pack,minutes)};
}
export function finishTreatment(state:KeeperState,offer:NonNullable<CheckOffer['treatment']>,result:Result,choice:'initial'|'push'|'luck'|'accept',pack:ScenarioPack,rng:Random,input:KeeperInput):Result {
  const target=state.players.find(p=>p.userId===offer.targetId);if(!target||target.wound?.id!==offer.woundId)throw new Error('伤口已经变化，不能套用旧治疗结果');
  const wound=structuredClone(target.wound);const updates:NonNullable<Result['playerUpdates']>[number]={userId:target.userId,wound};
  if(offer.method==='medicine'&&choice!=='luck')Object.assign(result,timedEffect(state,pack,60));
  if(offer.method==='first_aid')wound.firstAidAttempted=true;
  if(result.passed) {
    updates.hpGain=Math.min(target.hpMax-target.hp,offer.method==='first_aid'?1:rollFormula('1d3',rng));
    if(offer.method==='first_aid')wound.firstAidSuccess=true;else wound.medicineSuccess=true;
    updates.removeConditions=['昏迷'];
    if(target.conditions.includes('濒死')) {
      updates.removeConditions.push('濒死');
      if(offer.method==='first_aid')wound.stabilizedUntil=state.elapsedMinutes+60;
      else{delete wound.stabilizedUntil;delete wound.dyingAfterRound;}
    }
    result.text+=`；${target.name}恢复${updates.hpGain}HP${wound.stabilizedUntil?'，暂时稳定一小时，仍需医学救治':''}`;
  } else if(choice==='push') {
    result.playerEffects=[{userId:target.userId,hpLoss:Math.min(1,target.hp),conditions:target.hp<=1&&target.conditions.includes('重伤')?['濒死']:[]}];
    result.text+=`；孤注一掷治疗失败，${target.name}额外损失1HP`;
  }
  result.playerUpdates=[updates];
  // The pending failed check reserves this action until accept/luck. Apply
  // healing first, then the turn cost and any end-of-round dying checks.
  if(state.combat&&!result.pending){
    const projected=structuredClone(state);applyReceipt(projected,{id:`${input.id}:treatment`,key:'treatment',tool:'medical_treat',args:{},result});
    result.after=combatReceipt('combat_cost',{key:'treatment-cost',reason:'实际治疗占用本轮行动'},projected,input,pack,rng);
  }
  if(state.chase&&!result.pending){
    const projected=structuredClone(state);applyReceipt(projected,{id:`${input.id}:treatment`,key:'treatment',tool:'medical_treat',args:{},result});
    const recovered=projected.players.find(p=>p.userId===target.userId)!,participant=projected.chase!.participants.find(p=>p.id===`pc:${target.userId}`);
    if(physicallyIncapacitated(target)&&!physicallyIncapacitated(recovered)&&participant?.status==='out'&&projected.chase!.order.includes(participant.id)){participant.status='active';participant.remaining=0;}
    result.after=chaseReceipt('chase_cost',{key:'treatment-cost',reason:'原地急救占用本轮剩余行动'},projected,input,pack,rng);
  }
  return result;
}
export function advanceMedicalRound(state:KeeperState,rng:Random,round=(state.medicalRound??0)+1):Result {
  const effects:NonNullable<Result['playerEffects']>=[],updates:NonNullable<Result['playerUpdates']>=[];const logs:string[]=[];
  for(const pc of state.players) {
    if(pc.conditions.includes('死亡'))continue;
    const wound=pc.wound?structuredClone(pc.wound):undefined;
    if(wound?.stabilizedUntil!==undefined&&state.elapsedMinutes>=wound.stabilizedUntil&&!wound.medicineSuccess) {
      const stable=resolveCheck(percentile(0,rng),pc.attributes.con,'regular');logs.push(`${pc.name}临时稳定到期：${stable.text}`);
      if(!stable.passed){effects.push({userId:pc.userId,hpLoss:Math.min(1,pc.hp),conditions:['濒死','昏迷']});delete wound.stabilizedUntil;wound.dyingAfterRound=round+1;}
      else wound.stabilizedUntil+=60;
    }
    if(pc.conditions.includes('濒死')&&round>=(wound?.dyingAfterRound??round)&&round!==(wound?.lastDyingRound??-1)) {
      const check=resolveCheck(percentile(0,rng),pc.attributes.con,'regular');logs.push(`${pc.name}濒死CON：${check.text}`);
      if(!check.passed)effects.push({userId:pc.userId,hpLoss:pc.hp,conditions:['死亡']});
      if(wound)wound.lastDyingRound=round;
    }
    const update:NonNullable<Result['playerUpdates']>[number]={userId:pc.userId,...(wound?{wound}:{})};
    if(pc.insanity?.remainingRounds) {
      const insanity={...pc.insanity,remainingRounds:pc.insanity.remainingRounds-1};update.insanity=insanity;
      if(!insanity.remainingRounds){update.removeConditions=[`疯狂发作：${BOUTS[insanity.bout-1]}`,...(insanity.bout===6?['疯狂昏厥']:[])];logs.push(`${pc.name}${insanity.bout===6?'恢复知觉，':''}即时疯狂发作结束，基础期仍需处理`);}
    }
    updates.push(update);
  }
  return {userId:state.ownerId,text:logs.join('；')||'这一实际轮次没有新的濒死变化。',medicalRound:round,playerEffects:effects,playerUpdates:updates};
}
export function advancedReceipt(tool:string,args:Record<string,unknown>,state:KeeperState,input:KeeperInput,pack:ScenarioPack,rng:Random):ToolReceipt {
  const key=str(args.key,'key',80),pc=state.players.find(p=>p.userId===input.actorId);if(!pc)throw new Error('玩家不存在');str(args.reason,'规则依据');
  const base={id:`${input.id}:${key}`,key,tool,args};
  if(tool==='medical_round') {exact(args,['key','reason']);return {...base,result:{...advanceMedicalRound(state,rng),userId:input.actorId}};}
  if(tool==='insanity_bout') {
    exact(args,['key','reason']);if(!pc.conditions.some(c=>c.startsWith('临时疯狂')||c.startsWith('不定性疯狂')))throw new Error('尚未触发需要处理的疯狂发作');
    if(pc.insanity?.remainingRounds)throw new Error('正在发作，不重复抽取症状');
    const bout=rng(1,10),rounds=rng(1,10),indefinite=pc.conditions.some(c=>c.startsWith('不定性疯狂'));
    const temporaryUntil=indefinite?null:Math.max(pc.insanity?.temporaryUntil??0,state.elapsedMinutes+rng(1,10)*60);
    return {...base,result:{userId:pc.userId,text:`${pc.name}疯狂发作：${BOUTS[bout-1]}，持续${rounds}轮；${indefinite?'不定性疯狂仍需后续处理':`临时疯狂基础期至游戏第${temporaryUntil}分钟`}。按症状处理，后续攻击/逃跑仍须实际裁定。`,conditions:[`疯狂发作：${BOUTS[bout-1]}`,indefinite?'不定性疯狂基础期':'临时疯狂基础期',...(bout===6?['疯狂昏厥']:[])],playerUpdates:[{userId:pc.userId,insanity:{bout,remainingRounds:rounds,temporaryUntil},removeConditions:['临时疯狂：需要处理疯狂发作','不定性疯狂：需要处理疯狂发作']}]}};
  }
  if(tool!=='medical_treat')throw new Error('未知高级规则工具');
  const a=exact(args,['key','targetId','method','reason']),target=state.players.find(p=>p.userId===a.targetId),method=oneOf(a.method,['first_aid','medicine']);
  if(!target||target.sceneId!==pc.sceneId)throw new Error('患者不在现场');
  if(target.conditions.includes('死亡')||pc.conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥'].includes(c)))throw new Error('死亡不可治疗复活，施救者也必须能行动');
  if(!target.wound||target.hp>=target.hpMax)throw new Error('没有需要治疗的已记录伤口');
  if(state.offers[String(pc.userId)])throw new Error('先处理施救者待定的检定');
  if(method==='first_aid'&&(state.elapsedMinutes-target.wound.atMinute>60||target.wound.firstAidSuccess||target.wound.firstAidAttempted&&!target.conditions.includes('濒死')))throw new Error('急救时限已过、已成功或已尝试；失败后须明确选择孤注一掷，不能换key重复普通检定');
  if(method==='medicine'&&(state.combat||state.chase||target.wound.medicineSuccess||target.conditions.includes('濒死')))throw new Error('医学需要一小时及稳定患者，不能在追逐/战斗中或对未经急救的濒死者直接治疗');
  if(state.chase){
    const chase=state.chase,medic=chase.participants.find(p=>p.id===`pc:${pc.userId}`),patient=chase.participants.find(p=>p.id===`pc:${target.userId}`);
    if(chase.pendingCombat?.pending||chase.order[chase.index]!==medic?.id||medic?.status!=='active'||!medic.remaining)throw Error('急救只能在本人当前追逐行动且没有待定防御时进行');
    if(!patient||medic.position!==patient.position||medic.vehicleId||medic.passengerOf||patient.vehicleId||patient.passengerOf)throw Error('追逐急救须本人和患者实际在同一位置步行停下，车内并行尚不支持');
    if(heldRescue(chase,medic.id))throw Error('正在搬运者须先实际放下，不能同时腾手急救');
  }
  if(state.combat&&(state.combat.pending||state.combat.order[state.combat.index]!==`pc:${input.actorId}`))throw Error('急救只能在本人当前战斗行动且没有待定防御时进行');
  const targetValue=skillValue(pc,method==='first_aid'?'急救':'医学');
  const check=resolveCheck(percentile(0,rng),targetValue,'regular');const treatment={targetId:target.userId,method,woundId:target.wound.id};
  const pending:CheckOffer|undefined=!check.passed?{receiptId:base.id,skill:method==='first_aid'?'急救':'医学',target:targetValue,difficulty:'regular',roll:check.roll,bonus:0,purpose:`治疗${target.name}的已记录伤口`,success:'依规则完成治疗',failure:'治疗没有成功，患者伤势尚未改善',pushFailure:'强行继续失败会让患者额外损失1HP',treatment,riskReviewed:true}:undefined;
  const result:Result={...check,userId:input.actorId,text:`${pc.name}治疗${target.name}：${check.text}`,pending};
  return {...base,result:finishTreatment(state,treatment,result,'initial',pack,rng,input)};
}
