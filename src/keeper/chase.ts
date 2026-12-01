import type { ChaseParticipant, ChaseState, CombatState, KeeperInput, KeeperState, ScenarioPack, ToolReceipt } from './types';
import { applyReceipt, percentile, resolveCheck, rollFormula, skillValue, validateFormula, type Random } from './rules';
import { combatReceipt, injury, pcWeapon, weaponDamage } from './combat';
import { advanceMedicalRound, timedEffect } from './advanced';
import { validateScenario } from './scenario';
import { exact, integer, list, oneOf, str } from './validation';
import { drivingValue, vehicleImpact, vehicleMove, vehicleProfile } from './vehicles';
import {heldRescue,rescueAction,rescueMove,syncRescues} from './chase-rescue';
import {physicallyIncapacitated} from './aftermath';

const attackActions=['attack','escape_bite','maintain','release_bite','finish','execute'] as const;
/** The declared chase contract shares this allowance; surplus MOV actions do not reset it. */
export function chaseAttackLimit(id:string,pack:ScenarioPack):number {
  const combat=id.startsWith('npc:')?pack.npcs.find(n=>`npc:${n.id}`===id)?.combat:undefined;
  return combat?.firearm?1:combat?.attacks??1;
}
/** Mechanical counters only, not an intent classifier or a menu of legal tactics. */
export function chaseActionBudget(state:KeeperState,pack:ScenarioPack) {
  const chase=state.chase;if(!chase)return null;
  return {round:chase.round,currentActorId:chase.order[chase.index],pendingDefense:chase.pendingCombat?.pending?.targetUserId??null,
    attackActions,participants:chase.participants.map(p=>({id:p.id,status:p.status,remainingActions:p.remaining,
      attackAllowance:{used:p.attacks,limit:chaseAttackLimit(p.id,pack),remaining:Math.max(0,chaseAttackLimit(p.id,pack)-p.attacks)},
      ...(p.attackUses?{profileUses:p.attackUses}:{})}))};
}

/** Position is a location, never metres. A co-located pursuer can attack, not auto-kill. */
export function chaseReceipt(tool:string,args:Record<string,unknown>,state:KeeperState,input:KeeperInput,pack:ScenarioPack,rng:Random,continuing=false):ToolReceipt {
  const key=str(args.key,'key',80);str(args.reason,'追逐依据');
  const result:ToolReceipt['result']={userId:input.actorId,text:''};const receipt={id:`${input.id}:${key}`,key,tool,args,result};
  const actor=state.players.find(p=>p.userId===input.actorId);if(!actor)throw new Error('追逐玩家不存在');
  let liveState=state;
  let labelOrder=state.chase?.participants.map(p=>p.id)??[];
  const vehicles=new Map<string,string>(state.chase?.participants.filter(p=>p.vehicleId).map(p=>[p.id,p.vehicleId!])??[]);
  const info=(id:string)=>{
    if(id.startsWith('pc:')){const pc=liveState.players.find(p=>`pc:${p.userId}`===id);if(!pc||pc.mov===undefined)throw new Error('PC缺少明确MOV快照，请更新角色卡后开团');return {name:pc.name,mov:pc.mov,dex:pc.attributes.dex,con:pc.attributes.con,pc,npc:undefined};}
    const npc=pack.npcs.find(n=>`npc:${n.id}`===id);const vehicle=pack.vehicles?.find(v=>v.id===vehicles.get(id));if(!npc?.chase&&(!vehicle||!npc?.combat))throw new Error('NPC缺少来源明确的追逐属性');return {name:`对手${Math.max(0,labelOrder.filter(p=>p.startsWith('npc:')).indexOf(id))+1}`,...(npc!.chase??{mov:vehicle!.mov,dex:npc!.combat!.dex,con:0,build:vehicle!.build,skills:npc!.skills??{}}),pc:undefined,npc:npc!};
  };
  const alive=(id:string)=>{const p=info(id);return p.pc?p.pc.hp>0&&!p.pc.conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥'].includes(c)):(liveState.npcHealth?.[p.npc!.id]??p.npc!.combat?.hp??1)>0;};
  const readActions=(value:unknown,npcOnly=false)=>{
    const steps=list(value,'actions',16).map(v=>exact(v,['actorId','action','to','skill','spend','weapon','targetId','defense','bonus','shots','difficulty','speed','attackId','moveCost','check','refs','reason','method','ref']));
    for(const step of steps){const id=str(step.actorId);info(id);
      if(npcOnly&&(!id.startsWith('npc:')||!state.chase?.participants.some(p=>p.id===id)))throw Error('防御接续只能绑定本场NPC，不能代PC或引入其他敌人');
      if(id.startsWith('pc:')&&id!==`pc:${input.actorId}`)throw new Error('不能代替其他PC决定追逐行动');
      oneOf(step.action,['move','break','attack','wait','escape_bite','maintain','release_bite','finish','execute','carry','put_down']);if(step.spend!==undefined)integer(step.spend,0,2);
    }
    return steps;
  };
  if(tool==='chase_start') {
    const a=exact(args,['key','routeId','route','participants','roundSeconds','reason']);if(state.chase||state.combat||Object.keys(state.offers).length)throw new Error('先完成当前追逐、战斗或待定检定');
    const roundSeconds=integer(a.roundSeconds??6,1,60);
    const prepared=a.route===undefined?undefined:validateScenario({...pack,chases:[a.route]}).pack.chases![0];
    if(prepared&&!prepared.id.startsWith('live-'))throw new Error('现场路线ID须以live-开头，不能冒充模组原件');
    const route=prepared??pack.chases?.find(r=>r.id===a.routeId);if(!route)throw new Error('追逐路线没有来源');
    const entrants=list(a.participants,'participants',30).map(v=>{const p=exact(v,['id','side','vehicleId','passengerOf','escapeIfFaster']);if(p.vehicleId!==undefined&&p.passengerOf!==undefined)throw Error('不能同时驾驶和作为乘客');if(p.escapeIfFaster!==undefined&&typeof p.escapeIfFaster!=='boolean')throw Error('escapeIfFaster必须为布尔值');if(p.escapeIfFaster!==undefined&&(p.side!=='fleeing'||p.passengerOf!==undefined))throw Error('脱离选择只属于逃离者本人或实际驾驶者，乘客不能另行改变车辆速度');const id=str(p.id);if(p.vehicleId!==undefined){const vehicle=pack.vehicles?.find(v=>v.id===p.vehicleId);if(!vehicle)throw Error('没有来源明确的载具');vehicles.set(id,vehicle.id);}return {id,side:oneOf(p.side,['pursuer','fleeing']),...(p.escapeIfFaster===undefined?{}:{escapeIfFaster:p.escapeIfFaster as boolean}),...(p.vehicleId===undefined?{}:{vehicleId:str(p.vehicleId)}),...(p.passengerOf===undefined?{}:{passengerOf:str(p.passengerOf)})};});
    if(new Set(entrants.map(p=>p.id)).size!==entrants.length||!entrants.some(p=>p.id===`pc:${input.actorId}`)||!entrants.some(p=>p.side==='fleeing')||!entrants.some(p=>p.side==='pursuer'))throw new Error('追逐双方及参与者无效');
    labelOrder=entrants.map(p=>p.id);
    // Validate every participant and obstacle before the first speed die.
    for(const p of entrants){const data=info(p.id);if(!alive(p.id))throw new Error('失能者不能开始奔跑');if((data.pc?.sceneId??state.npcLocations?.[data.npc!.id]??data.npc!.sceneId)!==actor.sceneId)throw new Error('参与者不在初始现场');integer(data.mov,1,100);}
    if(new Set(entrants.filter(p=>p.vehicleId).map(p=>p.vehicleId)).size!==entrants.filter(p=>p.vehicleId).length)throw Error('一辆载具只能有一位驾驶者');
    for(const p of entrants){if(p.passengerOf){const driver=entrants.find(d=>d.id===p.passengerOf&&d.vehicleId);if(!driver||driver.side!==p.side)throw Error('乘客必须登记在同阵营的实际驾驶者名下');}if(p.vehicleId){const v=pack.vehicles!.find(v=>v.id===p.vehicleId)!;drivingValue(p.id,v.skill,state,pack);if((state.vehicleBuild?.[v.id]??v.build)<=0)throw Error('载具已毁，不能重开追逐自动修好');if(1+entrants.filter(o=>o.passengerOf===p.id).length>v.capacity)throw Error('载具超出人数容量');}}
    for(const obstacle of route.obstacles)validateFormula(obstacle.damage);
    const logs:string[]=[];
    const participants:ChaseParticipant[]=entrants.map(p=>{const data=info(p.id),v=pack.vehicles?.find(v=>v.id===p.vehicleId),build=v?(state.vehicleBuild?.[v.id]??v.build):undefined;const speed=p.passengerOf?null:resolveCheck(percentile(v&&build!<=Math.floor(v.build/2)?-1:0,rng),v?drivingValue(p.id,v.skill,state,pack):data.con,'regular');const mov=Math.max(1,(v?.mov??data.mov)+(speed?(!speed.passed?-1:['extreme','critical'].includes(speed.level)?1:0):0));if(speed)logs.push(`${data.name}${v?'驾驶':'速度'} ${speed.text}，MOV ${mov}`);return {...p,mov,dex:data.dex,position:0,actions:1,remaining:1,delay:0,attacks:0,status:'active',...(v?{vehicleBuild:build}:{})};});
    for(const p of participants)if(p.passengerOf)p.mov=participants.find(d=>d.id===p.passengerOf)!.mov;
    const fastestPursuer=Math.max(...participants.filter(p=>p.side==='pursuer').map(p=>p.mov));
    for(const p of participants)if(p.side==='fleeing'&&!p.passengerOf&&p.mov>fastestPursuer&&entrants.find(e=>e.id===p.id)?.escapeIfFaster!==false){p.status='escaped';logs.push(`${info(p.id).name}速度足以直接甩脱追踪`);}
    for(const p of participants)if(p.passengerOf)p.status=participants.find(d=>d.id===p.passengerOf)!.status;
    let active=participants.filter(p=>p.status==='active');
    if(!active.some(p=>p.side==='fleeing')){result.chase=null;result.chaseOutcome={routeId:route.id,round:1,participants:participants.map(({id,position,status})=>({id,position,status}))};result.text=logs.join('；');return receipt;}
    const slowFleeing=Math.min(...active.filter(p=>p.side==='fleeing').map(p=>p.mov));
    for(const p of active)if(p.side==='pursuer'&&p.mov<slowFleeing){p.status='out';logs.push(`${info(p.id).name}比最慢逃离者仍慢，落在后方，不加入本次追逐`);}
    for(const p of participants)if(p.passengerOf)p.status=participants.find(d=>d.id===p.passengerOf)!.status;
    active=participants.filter(p=>p.status==='active');
    if(!active.some(p=>p.side==='pursuer')){result.chase=null;result.chaseOutcome={routeId:route.id,round:1,participants:participants.map(({id,position,status})=>({id,position,status}))};result.text=logs.join('；');return receipt;}
    const slowPursuer=Math.min(...active.filter(p=>p.side==='pursuer').map(p=>p.mov));
    const front=fastestPursuer-slowPursuer;
    const slow=Math.min(...active.map(p=>p.mov));
    for(const p of active){p.position=p.side==='pursuer'?p.mov-slowPursuer:front+2+p.mov-slowFleeing;p.actions=p.passengerOf?1:1+p.mov-slow;p.remaining=p.actions;}
    const order=[...active].sort((a,b)=>b.dex-a.dex||a.id.localeCompare(b.id)).map(p=>p.id);
    const chase:ChaseState={routeId:route.id,round:1,roundSeconds,order,index:0,participants,defensesUsed:{},barrierHp:Object.fromEntries(route.obstacles.filter(o=>o.hp!==undefined).map(o=>[o.id,o.hp!])),...(prepared?{route:prepared,routeOrigin:'runtime' as const}:{routeOrigin:'module' as const})};
    result.chase=chase;result.text=`${logs.join('；')}。按DEX行动：${order.map(id=>info(id).name).join(' → ')}。追上只是接触，不等于抓住或死亡。`;return receipt;
  }
  if(!state.chase)throw new Error('当前没有追逐');
  const chase=structuredClone(state.chase),route=chase.route??pack.chases?.find(r=>r.id===chase.routeId);if(!route)throw new Error('追逐路线缺失');
  if(Object.values(state.offers).some(o=>o.treatment))throw Error('先结算本次治疗的接受失败或即时幸运，不能免费改变追逐行动');
  const staged=structuredClone(state);staged.chase=chase;
  liveState=staged;
  delete chase.continuation;
  const active=()=>chase.participants.filter(p=>p.status==='active');
  const hasFleeingBody=()=>chase.participants.some(p=>p.side==='fleeing'&&p.id.startsWith('pc:')&&p.status!=='escaped'&&!staged.players.find(pc=>`pc:${pc.userId}`===p.id)!.conditions.includes('死亡'));
  const current=()=>chase.participants.find(p=>p.id===chase.order[chase.index])!;
  const logs:string[]=syncRescues(chase,staged);const effects:NonNullable<ToolReceipt['result']['playerEffects']>=[];
  const protectedCombat=(attackerId:string,targetId:string)=>{
    const target=chase.participants.find(p=>p.id===targetId),attacker=chase.participants.find(p=>p.id===attackerId);
    const driver=target?.vehicleId?target:chase.participants.find(p=>p.id===target?.passengerOf);
    if(!driver?.vehicleId||attacker?.id===driver.id||attacker?.passengerOf===driver.id)return {state:staged,pack};
    const armor=vehicleProfile(driver,pack).armor,s=structuredClone(staged),p=structuredClone(pack);
    if(targetId.startsWith('pc:'))s.players.find(p=>`pc:${p.userId}`===targetId)!.armor+=armor;else p.npcs.find(n=>`npc:${n.id}`===targetId)!.combat!.armor+=armor;
    return {state:s,pack:p};
  };
  let appliedEffects=0;
  const syncEffects=()=>{
    for(const effect of effects.slice(appliedEffects))applyReceipt(staged,{...receipt,result:{userId:input.actorId,text:'',playerEffects:[effect]}});
    appliedEffects=effects.length;staged.npcHealth={...staged.npcHealth,...result.npcHealth};if(result.npcAmmo)staged.npcAmmo={...result.npcAmmo};if(result.npcJammed)staged.npcJammed=[...result.npcJammed];if(result.bites)staged.bites=structuredClone(result.bites);
  };
  const advance=()=>{
    syncEffects();logs.push(...syncRescues(chase,staged));for(const p of active())if(!alive(p.id))p.status='out';
    if(!hasFleeingBody()||!active().some(p=>p.side==='pursuer')){result.chase=null;return;}
    if(current().remaining>0&&current().status==='active')return;
    // One participant's empty turn cannot consume another PC's choices.
    for(let i=0;i<chase.order.length*10;i++) {
      chase.index=(chase.index+1)%chase.order.length;
      if(chase.index===0){chase.round++;
        if(chase.defensesUsed)chase.defensesUsed={};
        if(chase.roundSeconds!==undefined){const delta=chase.roundSeconds/60;applyReceipt(staged,{...receipt,result:{userId:input.actorId,text:'',...timedEffect(staged,pack,delta)}});result.timeMinutes=(result.timeMinutes??0)+delta;result.clocks={...staged.clocks};result.clockMinutes={...staged.clockMinutes};if(staged.npcRegeneration){result.npcRegeneration={...staged.npcRegeneration};result.npcHealth={...staged.npcHealth};}}
        const health=advanceMedicalRound(staged,rng);applyReceipt(staged,{...receipt,result:health});effects.push(...health.playerEffects??[]);appliedEffects=effects.length;result.playerUpdates=health.playerUpdates;result.medicalRound=health.medicalRound;
        logs.push(...syncRescues(chase,staged));
        for(const p of chase.participants)if(p.status==='out'&&p.id.startsWith('pc:')&&!p.vehicleId&&!p.passengerOf&&alive(p.id)){p.status='active';p.remaining=0;}
        if(!hasFleeingBody()){result.chase=null;return;}
        if(health.text!=='这一实际轮次没有新的濒死变化。')logs.push(health.text);
        for(const p of active()){if(!alive(p.id)){p.status='out';continue;}const paid=Math.min(p.actions,p.delay);p.delay-=paid;p.remaining=p.actions-paid;p.attacks=0;p.attackUses={};}}
      if(current().status==='active'&&current().remaining>0)return;
    }
    throw new Error('追逐延误超出推进预算');
  };
  const driverInjuries=(fresh:typeof effects)=>{
    syncEffects();for(const effect of fresh){const p=chase.participants.find(p=>p.id===`pc:${effect.userId}`&&p.vehicleId);if(!p||p.status!=='active')continue;const pc=staged.players.find(pc=>pc.userId===effect.userId)!;if(effect.hpLoss<pc.hpMax/2&&!effect.conditions.some(c=>['死亡','昏迷','濒死'].includes(c)))continue;
      const lost=pc.conditions.some(c=>['死亡','昏迷','濒死'].includes(c))||!resolveCheck(percentile((p.vehicleBuild??vehicleProfile(p,pack).build)<=Math.floor(vehicleProfile(p,pack).build/2)?-1:0,rng),drivingValue(p.id,vehicleProfile(p,pack).skill,staged,pack),'hard').passed;
      if(lost){logs.push(`${pc.name}受伤后失去载具控制，结算中等事故。`);const hp={...staged.npcHealth,...result.npcHealth};vehicleImpact(p,rollFormula('1d6',rng),'1d6',chase,staged,pack,rng,effects,hp,logs);result.npcHealth=hp;p.delay+=rng(1,3);}
    }
  };
  const finish=()=>{if(result.chase!==null)result.chase=chase;else result.chaseOutcome={routeId:chase.routeId,round:chase.round,participants:chase.participants.map(({id,position,status})=>({id,position,status}))};result.vehicleBuild=Object.fromEntries(chase.participants.filter(p=>p.vehicleId).map(p=>[p.vehicleId!,p.vehicleBuild!]));result.playerEffects=effects;result.text=logs.join('\n');return receipt;};
  if(tool==='chase_cost'){
    exact(args,['key','reason']);const p=current();if(chase.pendingCombat?.pending||p.id!==`pc:${input.actorId}`||p.status!=='active'||p.remaining<1)throw Error('治疗费用只能消耗本人当前实际追逐行动');
    p.remaining=0;logs.push(`${info(p.id).name}在当前位置完成本轮急救行动，剩余行动点已用完。`);advance();return finish();
  }
  if(tool==='chase_end'){exact(args,['key','reason']);if(chase.pendingCombat?.pending)throw new Error('先处理玩家防御');if(staged.bites?.some(b=>chase.participants.some(p=>p.id===`npc:${b.npcId}`)))throw Error('仍实际咬住，不能结束追逐跳过持续后果，须先按实际动作松口');result.chase=null;logs.push('依据实际停止追赶、躲藏或脱离结束追逐，伤害保留。');return finish();}
  if(tool==='chase_defend') {
    const a=exact(args,['key','defense','weapon','reason','following']);if(!chase.pendingCombat?.pending)throw new Error('没有追逐中的待定防御');
    const following=readActions(a.following??[],true),originalRound=chase.round;
    if(following.length&&new Set(state.players.map(p=>p.sceneId)).size!==1)throw Error('本轮防御接续先限定全团同场，分线须单独处理读者交付');
    const protection=protectedCombat(chase.pendingCombat.pending.attackerId,`pc:${input.actorId}`);
    const defended=combatReceipt('combat_defend',{key,defense:a.defense,weapon:a.weapon,reason:a.reason},{...protection.state,combat:chase.pendingCombat},input,protection.pack,rng);
    result.combatOutcome=defended.result.combatOutcome;
    effects.push(...defended.result.playerEffects??[]);result.npcHealth=defended.result.npcHealth;result.npcAmmo=defended.result.npcAmmo;result.npcJammed=defended.result.npcJammed;result.bites=defended.result.bites;result.ammoUsed=defended.result.ammoUsed;if(defended.result.defensesUsed)chase.defensesUsed={...defended.result.defensesUsed};logs.push(defended.result.text);chase.pendingCombat=null;driverInjuries(defended.result.playerEffects??[]);advance();
    const done=finish();
    if(following.length){
      const projected=structuredClone(state);applyReceipt(projected,done);const next=projected.chase;
      if(next&&next.round===originalRound&&!next.pendingCombat?.pending&&next.order[next.index]?.startsWith('npc:'))result.after=chaseReceipt('chase_round',{key:`${key}:following`,actions:following,reason:args.reason},projected,input,pack,rng,true);
    }
    return done;
  }
  if(tool!=='chase_round')throw new Error('未知追逐工具');
  const a=exact(args,['key','actions','reason']);if(chase.pendingCombat?.pending)throw new Error('追逐正等待目标玩家防御');
  const actions=readActions(a.actions,continuing);
  if(!actions.length)throw new Error('缺少追逐行动');
  for(const [stepIndex,step] of actions.entries()) {
    if(result.chase===null||chase.pendingCombat?.pending||continuing&&chase.round!==state.chase!.round)break;
    const p=current();if(p.id!==step.actorId){if(continuing){const prior=chase.participants.find(t=>t.id===step.actorId);if(prior?.status!=='active'||!prior.remaining)continue;}if(stepIndex===0&&!continuing)throw new Error('行动序列不符合DEX次序');break;}
    if(p.id.startsWith('pc:')&&p.id!==`pc:${input.actorId}`)throw new Error('等待下一位玩家自己行动');
    const data=info(p.id),action=String(step.action);
    if(action==='wait'){if(p.id.startsWith('npc:')&&staged.bites?.some(b=>`npc:${b.npcId}`===p.id&&b.attachedRound<chase.round))throw Error('仍咬住者本轮须明确maintain或release_bite，不能用wait跳过持续后果');p.remaining=0;logs.push(`${data.name}保留原地结束这一轮行动。`);advance();continue;}
    if(action==='carry'||action==='put_down'){logs.push(...rescueAction(step,p,chase,staged,pack,rng));advance();continue;}
    const hauling=heldRescue(chase,p.id);
    if(hauling&&action!=='move')throw Error('搬运中本轮只支持移动、等待或放下，先实际放下再攻击');
    if(attackActions.some(a=>a===action)) {
      const target=chase.participants.find(t=>t.id===step.targetId),body=target?.id.startsWith('pc:')?staged.players.find(pc=>`pc:${pc.userId}`===target.id):undefined;
      const attached=['maintain','release_bite'].includes(action)&&staged.bites?.some(b=>`npc:${b.npcId}`===p.id&&`pc:${b.targetUserId}`===target?.id);
      const helpless=['finish','execute'].includes(action)&&body&&physicallyIncapacitated(body)&&!body.conditions.includes('死亡')&&(action!=='execute'||body.hp===0);
      const eligible=target&&target.side!==p.side&&target.status!=='escaped'&&(attached||helpless||target.status==='active'&&alive(target.id)&&!['finish','execute'].includes(action));
      if(!eligible){if(continuing||stepIndex>0)continue;throw new Error('追逐攻击目标无效');}
      const weapon=data.pc?.weapons?.find(w=>w.name===step.weapon);if(p.position!==target.position&&!(weapon?.firearm||data.npc?.combat?.firearm))throw new Error('近战需在同一位置');
      if(p.attacks>=chaseAttackLimit(p.id,pack))throw new Error(`不能用多余行动点超过每轮攻击次数：${p.id}已用${p.attacks}/${chaseAttackLimit(p.id,pack)}；escape_bite等动作也共用此额度。不能执行的声明可作无变化的规则澄清，不掷骰、不扣AP/时间、不代玩家wait或另选动作。`);
      const combat:CombatState={round:chase.round,order:[p.id,target.id],index:0,remaining:1,skip:[],pending:null,attacksUsed:{[p.id]:p.attackUses??{}},...(chase.defensesUsed?{defensesUsed:{...chase.defensesUsed}}:{})};
      const protection=protectedCombat(p.id,target.id);
      const attacked=combatReceipt('combat_act',{key,action,targetId:target.id,weapon:step.weapon??'unarmed',defense:step.defense??'fight_back',bonus:step.bonus??0,...(step.attackId===undefined?{}:{attackId:step.attackId}),...(step.shots===undefined?{}:{shots:step.shots}),...(step.difficulty===undefined?{}:{difficulty:step.difficulty}),...(step.method===undefined?{}:{method:step.method}),...(step.ref===undefined?{}:{ref:step.ref}),reason:args.reason},{...protection.state,combat},input,protection.pack,rng);
      p.remaining--;p.attacks++;p.attackUses=attacked.result.attacksUsed?.[p.id]??attacked.result.combat?.attacksUsed?.[p.id]??p.attackUses;if(['maintain','release_bite'].includes(action))p.remaining=0;effects.push(...attacked.result.playerEffects??[]);result.npcHealth=attacked.result.npcHealth;result.npcAmmo=attacked.result.npcAmmo;result.npcJammed=attacked.result.npcJammed;result.bites=attacked.result.bites;result.ammoUsed=attacked.result.ammoUsed;if(attacked.result.defensesUsed)chase.defensesUsed={...attacked.result.defensesUsed};logs.push(attacked.result.text);driverInjuries(attacked.result.playerEffects??[]);
      if(attacked.result.combat?.pending){
        chase.pendingCombat=attacked.result.combat;
        const remaining=actions.slice(stepIndex+1);
        if(remaining.every(s=>String(s.actorId).startsWith('npc:')))chase.continuation={originTurnId:input.id,round:chase.round,scopeHash:'',actions:structuredClone(remaining)};
      }
      else advance();continue;
    }
    if(p.passengerOf)throw Error('乘客不能替驾驶者移动车辆，需自己选择射击或其他行动');
    if(staged.bites?.some(b=>`npc:${b.npcId}`===p.id||`pc:${b.targetUserId}`===p.id))throw Error('咬住状态未解除，不能用移动把双方无条件分离或拖走');
    if(p.vehicleId){const moved=vehicleMove(p,step,route,chase,staged,pack,rng);logs.push(...moved.logs);effects.push(...moved.effects);result.npcHealth=moved.npcHealth;advance();continue;}
    const to=step.to===undefined?p.position+1:integer(step.to,0,route.length);if(to>route.length)throw Error('前方路段尚未登记，须先用chase_extend补绘，不是道路终点或自动脱逃');
    const shortcut=route.shortcuts?.find(s=>s.from===p.position&&s.to===to);
    if(Math.abs(to-p.position)!==1&&!shortcut){if(continuing||stepIndex>0)break;throw new Error('没有来源支持的捷径，不能跳过险境');}
    const obstacle=shortcut?(shortcut.obstacleId?route.obstacles.find(o=>o.id===shortcut.obstacleId):undefined):route.obstacles.find(o=>o.at===Math.max(p.position,to));
    if(hauling&&(shortcut||obstacle&&!(obstacle.kind==='barrier'&&chase.barrierHp[obstacle.id]!==undefined&&chase.barrierHp[obstacle.id]<=0)))throw Error('搬运越障或捷径尚需专门裁定，先在当前位置放下，不能略过负重');
    if(action==='break') {
      if(!obstacle||obstacle.kind!=='barrier'||obstacle.hp===undefined)throw new Error('不是可破坏的有耐久障碍');
      const hp=chase.barrierHp[obstacle.id];if(hp<=0)throw new Error('障碍已破坏，改用移动');
      const name=String(step.weapon??'unarmed');const weapon=data.pc?pcWeapon(data.pc,name):name==='unarmed'?{damage:'1d3',firearm:false}:undefined;
      if(!weapon||weapon.firearm)throw new Error('破坏障碍需明确近战武器');validateFormula(weapon.damage);
      const damage=weaponDamage(weapon.damage,data.pc?.damageBonus??data.npc?.combat?.damageBonus??'0',false,false,rng);
      chase.barrierHp[obstacle.id]=Math.max(0,hp-damage);p.remaining--;logs.push(`${data.name}对${obstacle.name}造成${damage}点破坏，耐久剩余${chase.barrierHp[obstacle.id]}；位置不变。`);advance();continue;
    }
    const spend=integer(step.spend??0,0,2),payment=hauling?rescueMove(hauling,p,to,spend,logs):{cost:1,partial:false};
    if(payment.partial){advance();continue;}
    if(p.remaining<payment.cost+spend){if(continuing||stepIndex>0)break;throw new Error('本轮行动点不足以移动并购买奖励骰');}
    let passed=true;
    if(obstacle&&!(obstacle.kind==='barrier'&&chase.barrierHp[obstacle.id]!==undefined&&chase.barrierHp[obstacle.id]<=0)) {
      const skill=str(step.skill,'越障技能');if(!obstacle.skills.includes(skill))throw new Error('越障方法没有原文/预先裁定支持，先重新准备路线资料');
      const value=data.pc?skillValue(data.pc,skill):data.npc!.chase!.skills[skill];if(value===undefined)throw new Error('NPC没有明确的越障技能');
      const check=resolveCheck(percentile(spend,rng),value,obstacle.difficulty);passed=check.passed;logs.push(`${data.name}越过${obstacle.name}：${check.text}`);
      if(!passed){const delay=rng(1,3);const damage=rollFormula(obstacle.damage,rng);p.delay+=delay;
        if(data.pc){const effect=injury(data.pc,damage,rng);effects.push(effect);}else if(damage){const npc=data.npc!;result.npcHealth={...staged.npcHealth,...result.npcHealth,[npc.id]:Math.max(0,(result.npcHealth?.[npc.id]??staged.npcHealth?.[npc.id]??npc.combat?.hp??1)-damage)};}
        logs.push(`延误${delay}行动点${damage?`，伤害${damage}`:''}；${obstacle.kind==='hazard'?'仍到达对面':'仍被障碍阻挡'}。`);
      }
    } else if(spend)throw new Error('无越障检定，不能购买奖励骰');
    p.remaining-=payment.cost+spend;
    // Delay spends this round's remaining actions first, then carries its debt forward.
    const paid=Math.min(p.remaining,p.delay);p.remaining-=paid;p.delay-=paid;
    if(passed||obstacle?.kind==='hazard'){p.position=to;logs.push(`${data.name}到达位置${to}。`);}
    if(hauling){chase.participants.find(t=>t.id===hauling.targetId)!.position=p.position;logs.push(`${info(hauling.targetId).name}随实际搬运一同到达位置${p.position}，原伤势保留。`);}
    if(route.escapeAt.includes(p.position)&&p.side==='fleeing'){p.status='escaped';p.remaining=0;logs.push(`${data.name}达到已冻结的实际脱离条件。`);}
    if(hauling&&p.status==='escaped'){chase.participants.find(t=>t.id===hauling.targetId)!.status='escaped';logs.push(`${info(hauling.targetId).name}随搬运者一同脱离追踪，未因此治疗或苏醒。`);}
    advance();
    // Receipt effects are applied to a staged copy for subsequent actions, never twice to the final world.
    staged.npcHealth={...staged.npcHealth,...result.npcHealth};
  }
  return finish();
}
