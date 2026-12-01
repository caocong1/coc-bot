import type { Audience, KeeperDraft, KeeperInput, KeeperOperation, KeeperProposal, KeeperState, ScenarioChase, ScenarioPack, ScenarioScene, ToolReceipt } from './types';
import {extendChase} from './chase-route';
import {registerMeleeProfile} from './melee-equipment';
import {physicallyIncapacitated} from './aftermath';
import { bool, exact, integer, list, oneOf, record, str, strings } from './validation';
import { applyReceipt } from './rules';
import { advanceTime, clockTime, parallelJourneys,regenerateNPCs } from './time';
import { parseWorldCommand } from './world/validation';
import { advanceWorld, applyWorldCommand, seedWorld, syncWorld } from './world/kernel';
import type { WorldEvent } from './world/types';

const BEATS=['orientation','investigation','interaction','pressure','release','consequence','climax','closure','wait'] as const;
export function audience(value:unknown, state:KeeperState): Audience {
  if(value==='all')return 'all';
  const users=list(value,'audience',20).map(v=>integer(v,1,Number.MAX_SAFE_INTEGER));
  if(!users.length||new Set(users).size!==users.length||users.some(id=>!state.players.some(p=>p.userId===id)))throw new Error('收件人无效或不在本团');
  return users;
}
function users(value:unknown,state:KeeperState): number[] {
  const result=audience(value,state); if(result==='all')throw new Error('必须明确玩家 ID'); return result;
}
export function parseProposal(value:unknown,state:KeeperState): KeeperProposal {
  const p=exact(value,['beat','operations','usedReceiptIds','continuity'],'proposal');
  const b=exact(p.beat,['kind','tension','reason','spotlight'],'beat');
  const beat={kind:oneOf(b.kind,BEATS),tension:integer(b.tension,0,5),reason:str(b.reason),spotlight:list(b.spotlight,'spotlight',20).map(v=>integer(v,1,Number.MAX_SAFE_INTEGER))};
  if(beat.spotlight.some(id=>!state.players.some(p=>p.userId===id)))throw new Error('聚光灯对象不在团内');
  const operations=list(p.operations,'operations',24).map((value):KeeperOperation=>{
    const o=exact(value,['type','clueId','audience','method','checkId','reason','text','refs','improvised','users','sceneId','minutes','seconds','parallelTo','clockId','delta','npcId','note','resolved','endingId','factId','userId','name','action','id','description','fromSceneId','active','imageId','caption','status','leaderId','path','changes','item','profileId','routeId','fromLength','route','channel','complete']);
    switch(o.type) {
      case 'read_clue':{exact(o,['type','clueId','channel','text','refs','method','checkId','complete','reason']);return{type:'read_clue',clueId:str(o.clueId),channel:oneOf(o.channel,['public-media']),text:str(o.text,'实际读到的有限内容',3000),refs:strings(o.refs),method:str(o.method),...(o.complete===undefined?{}:{complete:bool(o.complete)}),...(o.checkId?{checkId:str(o.checkId)}:{}),reason:str(o.reason)};}
      case 'chase_extend':{exact(o,['type','routeId','fromLength','route','reason']);return {type:'chase_extend',routeId:str(o.routeId),fromLength:integer(o.fromLength,3,1_000_000),route:record(o.route) as unknown as ScenarioChase,reason:str(o.reason)};}
      case 'reveal': {exact(o,['type','clueId','audience','method','checkId','reason']); return {type:'reveal',clueId:str(o.clueId),audience:audience(o.audience,state),method:str(o.method),...(o.checkId?{checkId:str(o.checkId)}:{}),reason:str(o.reason)};}
      case 'observe': {exact(o,['type','text','audience','refs','sceneId','improvised','reason']); if(o.improvised!==undefined)bool(o.improvised);return {type:'observe',text:str(o.text),audience:audience(o.audience,state),refs:strings(o.refs),...(o.sceneId===undefined?{}:{sceneId:str(o.sceneId)}),reason:str(o.reason)};}
      case 'move': {exact(o,['type','users','sceneId','reason']); return {type:'move',users:users(o.users,state),sceneId:str(o.sceneId),reason:str(o.reason)};}
      case 'time': {exact(o,['type','minutes','seconds','parallelTo','reason']);if(o.minutes!==undefined&&o.seconds!==undefined)throw Error('time只能给minutes或seconds其一');const seconds=o.seconds===undefined?Math.round(Number(o.minutes)*60):integer(o.seconds,1,86400,'seconds');if(typeof (o.minutes??o.seconds)!=='number'||!Number.isSafeInteger(seconds)||seconds<1||seconds>86400)throw Error('time必须为1秒至一天的实际时长');return {type:'time',minutes:seconds/60,...(o.parallelTo===undefined?{}:{parallelTo:str(o.parallelTo)}),reason:str(o.reason)};}
      case 'clock': {exact(o,['type','clockId','delta','reason']); return {type:'clock',clockId:str(o.clockId),delta:integer(o.delta,-12,12),reason:str(o.reason)};}
      case 'npc': {exact(o,['type','npcId','note','reason']); return {type:'npc',npcId:str(o.npcId),note:str(o.note),reason:str(o.reason)};}
      case 'thread': {exact(o,['type','text','resolved']); return {type:'thread',text:str(o.text),resolved:bool(o.resolved)};}
      case 'end': {exact(o,['type','endingId','reason']); return {type:'end',endingId:str(o.endingId),reason:str(o.reason)};}
      case 'share': {exact(o,['type','factId','users','reason']);return {type:'share',factId:str(o.factId),users:users(o.users,state),reason:str(o.reason)};}
      case 'item': {exact(o,['type','userId','name','action','refs','reason']);return {type:'item',userId:integer(o.userId,1,Number.MAX_SAFE_INTEGER),name:str(o.name,'item',120),action:oneOf(o.action,['add','remove']),refs:strings(o.refs),reason:str(o.reason)};}
      case 'weapon_profile':{exact(o,['type','userId','item','profileId','refs','reason']);return {type:'weapon_profile',userId:integer(o.userId,1,Number.MAX_SAFE_INTEGER),item:str(o.item,'item',120),profileId:str(o.profileId),refs:strings(o.refs),reason:str(o.reason)};}
      case 'explore': {exact(o,['type','id','name','description','fromSceneId','reason']);return {type:'explore',id:str(o.id,'scene ID',80),name:str(o.name,'name',100),description:str(o.description),fromSceneId:str(o.fromSceneId),reason:str(o.reason)};}
      case 'npc_move': {exact(o,['type','npcId','sceneId','reason']);return {type:'npc_move',npcId:str(o.npcId),sceneId:str(o.sceneId),reason:str(o.reason)};}
      case 'clock_active': {exact(o,['type','clockId','active','reason']);return {type:'clock_active',clockId:str(o.clockId),active:bool(o.active),reason:str(o.reason)};}
      case 'follow': {exact(o,['type','leaderId','path','reason']);return {type:'follow',leaderId:o.leaderId===null?null:integer(o.leaderId,1,Number.MAX_SAFE_INTEGER),path:strings(o.path,'follow path',8),reason:str(o.reason)};}
      case 'world': {exact(o,['type','changes']);return {type:'world',changes:list(o.changes,'world changes',24).map(parseWorldCommand)};}
      case 'handout': {exact(o,['type','imageId','caption','reason']);return {type:'handout',imageId:str(o.imageId),caption:str(o.caption,'caption',200),reason:str(o.reason)};}
      case 'clue_status':{exact(o,['type','clueId','status','refs','reason']);return {type:'clue_status',clueId:str(o.clueId),status:oneOf(o.status,['available','destroyed','inaccessible']),refs:strings(o.refs),reason:str(o.reason)};}
      default:throw new Error('未知世界操作');
    }
  });
  return {beat,operations,usedReceiptIds:strings(p.usedReceiptIds),continuity:str(p.continuity)};
}
function targets(a:Audience,state:KeeperState):number[] {return a==='all'?state.players.map(p=>p.userId):a;}
export function scenesFor(state:KeeperState,pack:ScenarioPack):ScenarioScene[] {
  return [...pack.scenes,...state.extraScenes??[]].map(s=>({...s,exits:[...new Set([...s.exits,...state.connections?.[s.id]??[]])]}));
}
/** Preparations are fixed before dice are seen; review still gates their commit. */
export function preparedState(state:KeeperState,pack:ScenarioPack,input:KeeperInput,receipts:ToolReceipt[],extraSourceIds:string[]=[]):KeeperState {
  let next=structuredClone(state);let count=0;
  for(const receipt of receipts.filter(r=>r.tool==='prepare_action')) {
    if(!['action','world'].includes(input.kind)||state.offers[String(input.actorId)]||receipt.result.userId!==input.actorId)throw new Error('当前输入不能追加检定前准备');
    const operations=receipt.result.preparations;
    if(!operations||(count+=operations.length)>24)throw new Error('准备行动缺失或超出预算');
    if(operations.some(op=>!['move','time','weapon_profile','world','chase_extend'].includes(op.type)||input.kind==='world'&&op.type!=='chase_extend'||op.type==='move'&&(op.users.length!==1||op.users[0]!==input.actorId)||op.type==='weapon_profile'&&op.userId!==input.actorId))throw new Error('准备只允许当前PC的实际准备或中性路线延伸；宿主世界事务只可中性延伸，不得替PC行动或提前给结果');
    let sceneId=next.players.find(p=>p.userId===input.actorId)!.sceneId;
    for(const op of operations){
      if(op.type==='move')sceneId=op.sceneId;
      if(op.type==='world'){
        next.world??=seedWorld(next,pack);const actor=next.players.find(p=>p.userId===input.actorId)!;
        if(physicallyIncapacitated(actor)||!op.changes.length||op.changes.some(c=>c.kind!=='transfer'||c.fromId!==`pc:${input.actorId}`||c.toId!==`place:${sceneId}`||next.world!.entities[c.objectId]?.kind!=='object'||next.world!.entities[c.objectId]?.locationId!==c.fromId))throw Error('骰前世界准备仅允许清醒本人将直接持有的真实物件放在当前现场；不能取物、改环境、放到远处或代他人行动');
      }
    }
    const p=parseProposal({beat:{kind:'wait',tension:0,reason:'检定前的实际准备',spotlight:[input.actorId]},operations,usedReceiptIds:[],continuity:'按玩家声明完成准备，再裁定后续不确定行动'},next);
    const beats=next.beats,version=next.version;
    next=reduceTurn(next,pack,input,p,[],extraSourceIds);next.beats=beats;next.version=version;
  }
  return next;
}
export function reduceTurn(state:KeeperState,pack:ScenarioPack,input:KeeperInput,proposal:KeeperProposal,receipts:ToolReceipt[],extraSourceIds:string[]=[],worldEvents:WorldEvent[]=[]):KeeperState {
  const next=preparedState(state,pack,input,receipts,extraSourceIds);
  if(next.world||pack.world||proposal.operations.some(o=>o.type==='world')){
    next.world??=seedWorld(next,pack);next.world.pendingEvents=next.world.pendingEvents.filter(e=>e.revision>(state.world?.revision??0));
  }
  const validRef=(ref:string)=>pack.sources.some(s=>s.id===ref)||extraSourceIds.includes(ref);
  const received=new Set(receipts.map(r=>r.id));
  if(proposal.usedReceiptIds.length!==received.size || new Set(proposal.usedReceiptIds).size!==received.size || proposal.usedReceiptIds.some(id=>!received.has(id)))throw new Error('提案必须完整使用本轮真实回执，不能伪造或忽略失败');
  if(['hint','recap'].includes(input.kind)&&(proposal.operations.length||receipts.length))throw new Error('提示/回顾不能改变世界或偷掷骰');
  for(const receipt of receipts)applyReceipt(next,receipt);
  const freshPending=receipts.some(r=>!!r.result.pending);
  const origin=state.players.find(p=>p.userId===input.actorId)!.sceneId,elapsedBeforeTurn=state.elapsedMinutes;
  if(freshPending&&proposal.operations.some(o=>o.type!=='thread'))throw new Error('失败检定仍等待玩家选择，不能提前结算后果或发成功线索');
  for(const [index,op] of proposal.operations.entries()) {
    switch(op.type) {
      case 'read_clue':{
        const clue=pack.clues.find(c=>c.id===op.clueId);if(!clue)throw Error('部分阅读的原线索不存在');
        if(next.clueStatus?.[clue.id]&&next.clueStatus[clue.id]!=='available')throw Error('原线索载体已损毁或不可接触，不能凭空补出公开副本');
        if(op.channel!=='public-media'||!op.refs.length||op.refs.some(ref=>!validRef(ref)||!clue.refs.includes(ref)))throw Error('部分阅读须引用该线索真实来源，公开接触方式仍须独立审查');
        if(clue.requiresCheck){const checked=receipts.find(r=>r.id===op.checkId);if(!checked?.result.passed||checked.result.userId!==input.actorId||!['check','resolve_failure'].includes(checked.tool))throw Error('部分阅读不能绕过原线索的成功检定');}
        if(op.complete){
          if(op.text!==clue.text||clue.refs.some(ref=>!op.refs.includes(ref)))throw Error('完整读取须涵盖原线索全部文字与来源，不能把片段提升为完整发现');
          const known=next.facts.find(f=>f.id===clue.id);if(known&&known.audience!=='all')known.audience=[...new Set([...known.audience,input.actorId])];
          else if(!known)next.facts.push({id:clue.id,text:clue.text,audience:[input.actorId],refs:clue.refs,kind:'clue'});
        }else next.facts.push({id:`${input.id}:clue-read:${index}`,clueId:clue.id,partial:true,text:op.text,audience:[input.actorId],refs:op.refs,kind:'observation'});
        break;
      }
      case 'chase_extend': {if(receipts.some(r=>r.tool!=='prepare_action'))throw Error('有规则裁定时须先在准备中延伸前路，不能看结果后补图');extendChase(next,pack,input,op);break;}
      case 'reveal': {
        const clue=pack.clues.find(c=>c.id===op.clueId); if(!clue)throw new Error('线索不存在');
        if(next.clueStatus?.[clue.id]&&next.clueStatus[clue.id]!=='available')throw new Error('该线索载体已损毁或不可接触，不能为继续剧情自动重新发放；已知内容仍可记忆/分享');
        const recipients=targets(op.audience,next);
        if(recipients.some(id=>next.players.find(p=>p.userId===id)!.sceneId!==clue.sceneId))throw new Error('线索不能自动传给不在现场的人；需要角色实际分享');
        if(clue.requiresCheck) {
          const receipt=receipts.find(r=>r.id===op.checkId);
          if(!receipt?.result.passed || !recipients.includes(receipt.result.userId) || !['check','resolve_failure'].includes(receipt.tool))throw new Error('此证据需要相应成功检定');
        }
        const known=next.facts.find(f=>f.id===clue.id);
        if(known)known.audience=known.audience==='all'||op.audience==='all'?'all':[...new Set([...known.audience,...op.audience])];
        else next.facts.push({id:clue.id,text:clue.text,audience:op.audience,refs:clue.refs,kind:'clue'});
        break;
      }
      case 'observe': {
        if(op.refs.some(ref=>!validRef(ref)))throw new Error('观察引用未知来源');
        const location=op.sceneId??next.players.find(p=>p.userId===input.actorId)!.sceneId;
        if(!scenesFor(next,pack).some(s=>s.id===location)||targets(op.audience,next).some(id=>next.players.find(p=>p.userId===id)!.sceneId!==location))throw new Error(`现场观察不能自动跨场景公开：observe.sceneId=${location}须等于每位读者当时所在场景；分线应分别observe，明确sceneId与该处QQ读者，不能只把all换成跨场景数组。门口可实际听见的招呼也按听者地点记，不移动同伴；转述已有发现用share。`);
        // A live rendition is never a claim of literal source authority. Immutable
        // investigative disclosures use reveal; color cannot promote itself to evidence.
        next.facts.push({id:`${input.id}:fact:${index}`,text:op.text,audience:op.audience,refs:op.refs,kind:'improvisation'});
        break;
      }
      case 'move': {
        if(next.combat||next.chase)throw new Error('先按实际行动处理战斗/追逐脱离，不能直接转场跳过交锋');
        if(op.users.some(id=>id!==input.actorId&&(!next.following?.[String(id)]||next.following[String(id)].leaderId!==input.actorId||next.following[String(id)].path[0]!==op.sceneId)))throw new Error('当前输入只能移动该玩家自己的PC；队友需要各自声明行动或预先明确跟随这条路线');
        if(op.users.some(id=>id!==input.actorId)&&receipts.some(r=>r.tool!=='prepare_action'))throw new Error('不能用跟随许可替队友越过需要自己裁定的风险');
        const scenes=scenesFor(next,pack);
        if(!scenes.some(s=>s.id===op.sceneId))throw new Error('目标场景不存在');
        for(const id of op.users) {
          const pc=next.players.find(p=>p.userId===id)!;
          if(pc.sceneId!==op.sceneId&&!scenes.find(s=>s.id===pc.sceneId)!.exits.includes(op.sceneId))throw new Error('移动不满足场景连接；不能跳过中间行程');
          if(next.offers[String(id)])throw new Error('移动前先处理该玩家待定的检定');
          if(id!==input.actorId&&pc.sceneId!==next.players.find(p=>p.userId===input.actorId)!.sceneId&&pc.sceneId!==state.players.find(p=>p.userId===input.actorId)!.sceneId)throw new Error('跟随者已分离，不能隔空带走');
          pc.sceneId=op.sceneId;
          const following=next.following?.[String(id)];if(following){if(following.path[0]===op.sceneId)following.path.shift();else following.path=[];if(!following.path.length)delete next.following![String(id)];}
        }
        if(next.world)syncWorld(next.world,next,pack,input.id);
        break;
      }
      case 'time': {
        let minutes=op.minutes;
        if(op.parallelTo) {
          const journey=parallelJourneys(next,input.actorId,origin).find(j=>j.id===op.parallelTo);
          const to=next.players.find(p=>p.userId===input.actorId)!.sceneId;
          if(!journey||journey.to!==to||op.minutes!==journey.minutes)throw new Error('并行行程必须引用自己尚未另行行动前、同起点终点与时长的真实同伴行程');
          minutes=Math.max(0,journey.end-next.elapsedMinutes);
        }
        Object.assign(next,regenerateNPCs(next,pack,minutes),clockTime(next,pack,minutes));advanceTime(next,minutes);
        if(next.world)advanceWorld(next.world,Math.round(next.elapsedMinutes*60),next,pack);
        break;
      }
      case 'clock': {
        const clock=pack.clocks.find(c=>c.id===op.clockId); if(!clock)throw new Error('时钟不存在');
        const value=(next.clocks[op.clockId]??0)+op.delta;
        if(!op.delta || value<0||value>clock.segments)throw new Error('时钟变化越界');
        next.clocks[op.clockId]=value; break;
      }
      case 'npc': {
        if(!pack.npcs.some(n=>n.id===op.npcId))throw new Error('NPC 不存在');
        next.npcNotes[op.npcId]=op.note; break;
      }
      case 'thread': {
        next.openThreads=next.openThreads.filter(t=>t!==op.text);
        if(!op.resolved)next.openThreads.push(op.text); break;
      }
      case 'end': {
        if(next.combat||next.chase)throw new Error('不能跳过尚未处理的交锋/追逐直接结团');
        const ending=pack.endings.find(e=>e.id===op.endingId);
        if(!ending || ending.requiresClues.some(id=>!next.facts.some(f=>f.id===id)))throw new Error('结局的证据条件尚未满足');
        if(Object.keys(next.offers).length)throw new Error('不能跳过未结算检定直接结团');
        next.status='ended';next.endingId=ending.id; break;
      }
      case 'share': {
        const fact=next.facts.find(f=>f.id===op.factId);
        if(!fact||fact.audience!=='all'&&!fact.audience.includes(input.actorId))throw new Error('不能分享自己不知道的信息');
        if(fact.audience!=='all') {
          const merged=[...new Set([...fact.audience,...op.users])];
          fact.audience=next.players.every(p=>merged.includes(p.userId))?'all':merged;
        }
        break;
      }
      case 'item': {
        if(next.world)throw Error('已启用唯一物件世界，请使用world create/transfer/set记录物品，不能只改背包');
        const pc=next.players.find(p=>p.userId===op.userId);
        if(!pc||pc.userId!==input.actorId)throw new Error('只能处理当前行动玩家的物品');
        if(op.refs.some(ref=>!validRef(ref)))throw new Error('物品引用未知来源');
        if(op.action==='remove') {
          const at=pc.inventory.indexOf(op.name);if(at<0)throw new Error('没有这件物品');pc.inventory.splice(at,1);
        } else {if(pc.inventory.length>=100)throw new Error('物品记录超限');pc.inventory.push(op.name);}
        next.facts.push({id:`${input.id}:item:${index}`,text:`${pc.name}${op.action==='add'?'获得':'使用或失去'}了${op.name}。`,audience:[pc.userId],refs:op.refs,kind:op.refs.length?'observation':'improvisation'});
        break;
      }
      case 'weapon_profile':{
        if(receipts.some(r=>r.tool!=='prepare_action'))throw Error('武器资料须在结算前冻结，不能根据已见结果登记');
        if(!op.refs.length||op.refs.some(ref=>!validRef(ref)))throw Error('武器资料引用未知来源');
        registerMeleeProfile(next,input,op,pack.sources);break;
      }
      case 'explore': {
        if(!op.id.startsWith('improv-')||scenesFor(next,pack).some(s=>s.id===op.id))throw new Error('即兴场景 ID 需要唯一且以 improv- 开头');
        if(next.players.find(p=>p.userId===input.actorId)?.sceneId!==op.fromSceneId)throw new Error('即兴探索必须从当前角色所在地出发');
        if((next.extraScenes?.length??0)>=50)throw new Error('即兴场景预算已满');
        next.extraScenes??=[];next.extraScenes.push({id:op.id,name:op.name,description:op.description,keeperNotes:`即兴，依据：${op.reason}；不得改写剧本真相`,exits:[op.fromSceneId],refs:[]});
        next.connections??={};next.connections[op.fromSceneId]=[...new Set([...next.connections[op.fromSceneId]??[],op.id])];
        break;
      }
      case 'npc_move': {
        if(next.combat?.order.includes(`npc:${op.npcId}`)||next.chase?.participants.some(p=>p.id===`npc:${op.npcId}`))throw Error('参战或参追NPC的移动须消耗真实先攻行动，不能通过世界操作免费转场');
        if(!pack.npcs.some(n=>n.id===op.npcId)||!scenesFor(next,pack).some(s=>s.id===op.sceneId))throw new Error('NPC 或地点不存在');
        next.npcLocations??={};next.npcLocations[op.npcId]=op.sceneId;break;
      }
      case 'clock_active': {
        const clock=pack.clocks.find(c=>c.id===op.clockId);if(!clock)throw new Error('时钟不存在');
        next.clockMinutes??={};next.clockMinutes[op.clockId]??=(next.clockActive?.[op.clockId]??clock.startsActive!==false)?next.elapsedMinutes:0;
        next.clockActive??={};next.clockActive[op.clockId]=op.active;break;
      }
      case 'follow': {
        next.following??={};if(op.leaderId===null){if(op.path.length)throw new Error('取消跟随须为空路线');delete next.following[String(input.actorId)];break;}
        if(op.leaderId===input.actorId||!next.players.some(p=>p.userId===op.leaderId)||!op.path.length)throw new Error('跟随对象或路线无效');
        const scenes=scenesFor(next,pack);let at=next.players.find(p=>p.userId===input.actorId)!.sceneId;
        for(const id of op.path){if(!scenes.find(s=>s.id===at)?.exits.includes(id))throw new Error('跟随路线必须逐段相连');at=id;}
        next.following[String(input.actorId)]={leaderId:op.leaderId,path:[...op.path]};break;
      }
      case 'world': {
        syncWorld(next.world!,next,pack,input.id);
        for(const command of op.changes)applyWorldCommand(next.world!,command,next,pack,input,new Set([...pack.sources.map(s=>s.id),...extraSourceIds]),worldEvents);
        break;
      }
      case 'handout': {
        if(!next.imageIds?.includes(op.imageId))throw new Error('手册图片不在本团批准列表');
        break;
      }
      case 'clue_status': {
        if(!pack.clues.some(c=>c.id===op.clueId)||!op.refs.length||op.refs.some(ref=>!validRef(ref)))throw new Error('线索状态改变没有有效来源');
        next.clueStatus??={};if(next.clueStatus[op.clueId]==='destroyed'&&op.status==='available')throw new Error('已毁原载体不能自动复活；现有副本必须是另一个有来源的线索');
        next.clueStatus[op.clueId]=op.status;break;
      }
    }
  }
  if(!['hint','recap'].includes(input.kind))next.beats=[...next.beats,proposal.beat].slice(-24);
  if(!['hint','recap','world'].includes(input.kind)){
    const to=next.players.find(p=>p.userId===input.actorId)!.sceneId;
    if(to!==origin&&next.elapsedMinutes>elapsedBeforeTurn){next.journeys=[...(next.journeys??[]).filter(j=>j.id!==input.id),{id:input.id,actorId:input.actorId,from:origin,to,minutes:next.elapsedMinutes-elapsedBeforeTurn,start:elapsedBeforeTurn,end:next.elapsedMinutes,version:state.version+1}].slice(-32);}
    next.actorVersions={...next.actorVersions,[String(input.actorId)]:state.version+1};
  }
  if(next.facts.length>2000 || next.openThreads.length>100)throw new Error('会话记录预算已满，请先收束/整理，不能静默丢失事实');
  if(next.world){advanceWorld(next.world,Math.round(next.elapsedMinutes*60),next,pack);syncWorld(next.world,next,pack,input.id);}
  if(next.players.length&&next.players.every(p=>p.conditions.some(c=>['死亡','永久疯狂'].includes(c)))){next.status='ended';next.endReason='all-investigators-lost';}
  return next;
}

export function visibleView(state:KeeperState,pack:ScenarioPack,userId?:number) {
  const facts=state.facts.filter(f=>f.audience==='all'||userId!==undefined&&f.audience.includes(userId));
  const common=new Set(state.players.map(p=>p.sceneId));
  const allScenes=scenesFor(state,pack);
  const scenes=allScenes.filter(s=>userId!==undefined?state.players.find(p=>p.userId===userId)?.sceneId===s.id:common.size===1&&common.has(s.id)).map(s=>({id:s.id,name:s.name,description:s.description}));
  const readerScene=state.players.find(p=>p.userId===userId)?.sceneId;
  const players=state.players.map(p=>({userId:p.userId,name:p.name,location:(userId===undefined?common.size===1:p.sceneId===readerScene)?allScenes.find(s=>s.id===p.sceneId)!.name:'分线中',...(userId===p.userId?{hp:p.hp,san:p.san,luck:p.luck,conditions:p.conditions,inventory:p.inventory}:{})}));
  return {title:pack.title,premise:pack.premise,scenes,facts:facts.map(f=>({id:f.id,text:f.text,authority:f.kind==='clue'?'source-clue':'runtime-observation'})),players,elapsedMinutes:state.elapsedMinutes};
}
export function validateDraft(draft:KeeperDraft,state:KeeperState):void {
  if(typeof draft.publicText!=='string'||draft.publicText.length>5000)throw new Error('公开叙述超限');
  if(draft.privateTexts.length>state.players.length)throw new Error('私聊过量');
  if((draft.images?.length??0)>4||new Set(draft.images?.map(i=>i.id)??[]).size!==(draft.images?.length??0))throw new Error('单轮手册图片过多或重复');
  const seen=new Set<number>();
  for(const p of draft.privateTexts) {
    if(!state.players.some(pc=>pc.userId===p.userId)||seen.has(p.userId))throw new Error('私聊对象无效');
    seen.add(p.userId); str(p.text,'私聊正文',5000);
  }
  for(const t of [draft.publicText,...draft.privateTexts.map(p=>p.text),...draft.images?.map(image=>image.caption)??[]]) {
    if(/\[CQ:|\[SHOW_IMAGE:|\[TIME_|\[PRIVATE:|\[SCENE:/i.test(t))throw new Error('叙述中不允许传输/旧控制指令');
  }
}
