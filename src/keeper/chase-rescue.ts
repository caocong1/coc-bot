import type {ChaseParticipant,ChaseRescue,ChaseState,KeeperState,ScenarioPack} from './types';
import {physicallyIncapacitated} from './aftermath';
import {percentile,resolveCheck,type Random} from './rules';
import {integer,oneOf,str,strings} from './validation';

export function heldRescue(chase:ChaseState,carrierId:string):ChaseRescue|undefined {
  return chase.rescues?.find(r=>r.carrierId===carrierId&&r.holding);
}
/** No automatic injury on letting go, and no continued authority after recovery. */
export function syncRescues(chase:ChaseState,state:KeeperState):string[] {
  const logs:string[]=[];
  for(const r of chase.rescues??[])if(r.holding){
    const carrier=state.players.find(p=>`pc:${p.userId}`===r.carrierId)!,target=state.players.find(p=>`pc:${p.userId}`===r.targetId)!;
    if(physicallyIncapacitated(carrier)||!physicallyIncapacitated(target)){
      r.holding=false;delete r.progress;
      const participant=chase.participants.find(p=>p.id===r.targetId)!;
      if(!physicallyIncapacitated(target)&&participant.status==='out'){participant.status='active';participant.remaining=0;}
      logs.push(`${carrier.name}与${target.name}的搬运关系解除，位置和原伤势保留。`);
    }
  }
  return logs;
}

/** One conscious PC may move an actually incapacitated ally; never infer another PC's cooperation. */
export function rescueAction(step:Record<string,unknown>,carrier:ChaseParticipant,chase:ChaseState,state:KeeperState,pack:ScenarioPack,rng:Random):string[] {
  const own=state.players.find(p=>`pc:${p.userId}`===carrier.id);
  if(!own||physicallyIncapacitated(own)||carrier.vehicleId||carrier.passengerOf)throw Error('本轮只支持本人清醒步行救援，不能代NPC、载具或乘客搬运');
  if(carrier.remaining<1)throw Error('搬起或放下需要一个实际行动点');
  const holding=heldRescue(chase,carrier.id);
  if(step.action==='put_down'){
    if(!holding||step.targetId!==undefined&&step.targetId!==holding.targetId)throw Error('没有正在搬运的该同伴');
    holding.holding=false;delete holding.progress;carrier.remaining--;
    return [`${own.name}将同伴放在当前位置${carrier.position}，消耗1行动点；原伤势不变。`];
  }
  if(holding)throw Error('已在搬运同伴，不能重复搬起、重置成本或再搬一人');
  const targetId=str(step.targetId),target=chase.participants.find(p=>p.id===targetId),body=state.players.find(p=>`pc:${p.userId}`===targetId);
  if(!target||!body||target.id===carrier.id||target.side!==carrier.side||target.status==='escaped'||!physicallyIncapacitated(body))throw Error('只能救援本次追逐中实际物理失能的同伴，不能替清醒PC决定移动');
  if(target.position!==carrier.position||body.sceneId!==own.sceneId)throw Error('须先实际到达同伴所在位置，不能隔空搬起');
  if(target.vehicleId||target.passengerOf||chase.rescues?.some(r=>r.holding&&(r.targetId===targetId||r.targetId===carrier.id)))throw Error('不能复制、套叠搬运或从载具中直接取走乘员');
  if(state.bites?.some(b=>[carrier.id,target.id].includes(`npc:${b.npcId}`)||[carrier.id,target.id].includes(`pc:${b.targetUserId}`))||chase.pendingCombat?.holds?.some(h=>[carrier.id,target.id].includes(h.holderId)||[carrier.id,target.id].includes(h.targetId)))throw Error('须先解除实际咬住或束缚，不能借搬运免费分离');
  const moveCost=integer(step.moveCost,1,5),check=oneOf(step.check,['none','strength']),refs=strings(step.refs,'搬运裁定来源',10),reason=str(step.reason,'搬运方法与负重裁定',1000);
  if(!refs.length||refs.some(id=>!pack.sources.some(s=>s.id===id)))throw Error('搬运裁定须引用实际提供的来源');
  if(body.attributes.siz>own.attributes.str+100)throw Error('超过本人STR+100的人类物理上限，须另行建立真实协作，不能独自搬起');
  const prior=chase.rescues?.find(r=>r.carrierId===carrier.id&&r.targetId===targetId);
  if(prior&&(prior.moveCost!==moveCost||prior.check!==check))throw Error('本次已固定搬运检定与费用，不能看到失败或危险后改档案');
  const record=prior??{carrierId:carrier.id,targetId,moveCost,check,refs,reason,holding:false};
  if(!prior)(chase.rescues??=[]).push(record);
  carrier.remaining--;
  const logs:string[]=[];
  if(check==='strength'){
    const difficulty=body.attributes.siz>=90?'extreme':body.attributes.siz>=50?'hard':'regular';
    const roll=resolveCheck(percentile(0,rng),own.attributes.str,difficulty);
    logs.push(`${own.name}托起${body.name}：力量${roll.text}。`);
    if(!roll.passed)return [`${own.name}尝试托起${body.name}：力量${roll.text}；未建立搬运关系，消耗1行动点，原位置/伤势保留。`];
  }
  record.holding=true;delete record.progress;target.status='out';target.remaining=0;
  return [...logs,`${own.name}托住${body.name}，消耗1行动点；每相邻位置需${moveCost}行动点（骰前固定的KP负重裁定），双方仍在位置${carrier.position}，原伤势保留。`];
}

/** Pay before arrival. A one-AP character can finish a two-AP haul over two rounds. */
export function rescueMove(r:ChaseRescue,p:ChaseParticipant,to:number,spend:number,logs:string[]):{cost:number;partial:boolean} {
  if(r.progress&&r.progress.to!==to){delete r.progress;logs.push('改变搬运方向，前次未完成的移动投入不返还。');}
  const cost=r.moveCost-(r.progress?.paid??0);
  if(p.remaining<cost+spend){
    if(spend)throw Error('未付清搬运移动费用，不能提前购买越障奖励');
    r.progress={to,paid:(r.progress?.paid??0)+p.remaining};p.remaining=0;
    logs.push(`搬运移动尚未完成，已付${r.progress.paid}/${r.moveCost}行动点；双方仍在位置${p.position}。`);
    return {cost:0,partial:true};
  }
  delete r.progress;return {cost,partial:false};
}
