import type { KeeperInput, KeeperState, ScenarioPack } from '../types';
import type { WorldCommand, WorldEffect, WorldEntity, WorldEvent, WorldSeed, WorldState, WorldTask, WorldTest, WorldValue } from './types';
import { canonical } from '../validation';

const own=(o:object,k:string)=>Object.hasOwn(o,k);
const mechanical=new Set(['hp','hpmax','san','luck','mp','armor','conditions','attributes','skills','weapons','inventory','alive','dead','sceneid','str','con','siz','dex','app','int','pow','edu','mov','build','damagebonus']);
const playerId=(id:string)=>/^pc:[1-9]\d*$/.test(id)?Number(id.slice(3)):null;
export function emptyWorld(nowSecond=0):WorldState {return {schema:1,revision:0,nowSecond,arrivedAt:{},entities:{},links:{},rules:{},constraints:{},ruleActive:{},ruleFired:[],tasks:{},knowledge:{},lastEvents:[],pendingEvents:[]};}
function entity(w:WorldState,id:string):WorldEntity {const e=w.entities[id];if(!e)throw Error(`世界实体不存在：${id}`);return e;}
export function worldPlace(w:WorldState,id:string):string|undefined {
  const seen=new Set<string>();let e=entity(w,id);
  for(let i=0;i<64;i++){if(seen.has(e.id))throw Error('实体包含关系循环');seen.add(e.id);if(e.kind==='place')return e.id;if(!e.locationId)return undefined;e=entity(w,e.locationId);}throw Error('实体包含层级过深');
}
function property(w:WorldState,id:string,key:string):{known:boolean;value?:WorldValue} {const e=entity(w,id);return key==='locationId'?{known:!!e.locationId,...(e.locationId?{value:e.locationId}:{})}:own(e.props,key)?{known:true,value:e.props[key]}:{known:false};}
export function worldMatches(w:WorldState,conditions:WorldTest[]):boolean {return conditions.every(c=>{const p=property(w,c.entityId,c.key);return (c.known===undefined||p.known===c.known)&&(!own(c,'equals')||p.known&&canonical(p.value)===canonical(c.equals));});}
function validateRefs(refs:string[],validRefs:Set<string>):void {if(refs.some(id=>!validRefs.has(id)))throw Error('世界操作引用了未知来源');}
function checkConstraints(w:WorldState):void {for(const c of Object.values(w.constraints??{}))if(worldMatches(w,c.when)&&!worldMatches(w,c.requires))throw Error(`世界状态违反已冻结约束 ${c.id}：${c.reason}`);}
function putLink(w:WorldState,link:WorldState['links'][string]):void {
  entity(w,link.fromId);entity(w,link.toId);validateTests(w,link.conditions);
  if(link.kind==='communication'&&link.seconds!==0)throw Error('同步通信通道必须为零延迟；延迟投递须登记计划');
  if(link.kind!=='communication'&&(entity(w,link.fromId).kind!=='place'||entity(w,link.toId).kind!=='place'))throw Error('物理通路的端点必须是地点');
  for(const old of Object.values(w.links))if(link.kind!=='communication'&&old.id.startsWith('path:')&&(old.fromId===link.fromId&&old.toId===link.toId||link.bidirectional&&old.fromId===link.toId&&old.toId===link.fromId))delete w.links[old.id];
  w.links[link.id]=structuredClone(link);
}
function pathLinks(w:WorldState,from:string|undefined,to:string){return Object.values(w.links).filter(l=>l.kind!=='communication'&&(l.fromId===from&&l.toId===to||l.bidirectional&&l.toId===from&&l.fromId===to));}
function canTell(w:WorldState,from:string,to:string):boolean {const a=worldPlace(w,from),b=worldPlace(w,to);if(a&&a===b)return true;return Object.values(w.links).some(l=>l.kind==='communication'&&worldMatches(w,l.conditions)&&((l.fromId===from||l.fromId===a)&&(l.toId===to||l.toId===b)||l.bidirectional&&(l.toId===from||l.toId===a)&&(l.fromId===to||l.fromId===b)));}
function assertProperty(e:WorldEntity,key:string,value:WorldValue):void {
  if(!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(key)||['__proto__','constructor','prototype','locationId'].includes(key))throw Error('世界属性键无效或必须使用空间操作');
  if((e.kind==='pc'||e.kind==='npc')&&mechanical.has(key.toLowerCase()))throw Error('世界属性不能覆盖宿主角色规则');
  if(typeof value==='number'&&!Number.isFinite(value)||typeof value==='string'&&value.length>1000)throw Error('世界属性值超限');
}
function validateTests(w:WorldState,tests:WorldTest[]):void {for(const t of tests)property(w,t.entityId,t.key);}
function validateEffects(w:WorldState,effects:WorldEffect[],seconds:number):void {
  for(const e of effects){const subject=entity(w,e.entityId);if(e.kind==='set'){assertProperty(subject,e.key,e.value);continue;}
    if(subject.kind==='pc')throw Error('后台世界事件不能替PC选择移动');
    entity(w,e.fromId);const destination=entity(w,e.toId);
    if(subject.kind==='object'&&destination.kind==='npc'){if(inventoryOwner(w,e.fromId))throw Error('后台不能无检定自动从PC身上夺取物品');continue;}
    if(destination.kind!=='place')throw Error('后台移动只能到已登记地点');
    const links=pathLinks(w,e.fromId,e.toId);if(!links.length||seconds<Math.min(...links.map(l=>l.seconds)))throw Error('计划行程不足最短通行时间或没有连接');
  }
}
/** The root holder, including objects inside bags; a nested container is no permission bypass. */
function inventoryOwner(w:WorldState,id:string):number|null {const seen=new Set<string>();let e=entity(w,id);for(let i=0;i<64;i++){if(seen.has(e.id))throw Error('实体包含关系循环');seen.add(e.id);if(e.kind==='pc')return playerId(e.id);if(!e.locationId)return null;e=entity(w,e.locationId);}throw Error('实体包含层级过深');}
function syncInventory(w:WorldState,state:KeeperState):void {for(const pc of state.players){const objects=Object.values(w.entities).filter(e=>e.kind==='object'&&inventoryOwner(w,e.id)===pc.userId);if(objects.length>100)throw Error('物品记录超限');pc.inventory=objects.map(e=>e.name);}}
function emit(w:WorldState,value:Omit<WorldEvent,'id'|'revision'|'atSecond'|'present'>,atSecond=w.nowSecond):WorldEvent {
  if(w.pendingEvents.length>=256)throw Error('单次世界因果变化超过预算，未静默截断');
  const locations=new Set(value.entityIds.filter(id=>w.entities[id]).map(id=>worldPlace(w,id)).filter(Boolean));
  const present=Object.values(w.entities).filter(e=>['pc','npc'].includes(e.kind)&&locations.has(worldPlace(w,e.id))).map(e=>e.id);
  const revision=++w.revision,event={...value,id:`world-event-${revision}`,revision,atSecond,present};w.pendingEvents.push(event);w.lastEvents=[...w.lastEvents,event].slice(-24);
  for(const id of event.witnesses){entity(w,id);w.knowledge[id]=[...w.knowledge[id]??[],{eventId:event.id,mode:'witness'}];}
  return event;
}
function causesExist(w:WorldState,causes:string[],inputId:string,archive:WorldEvent[]):void {
  for(const id of causes)if(id!==inputId&&!w.lastEvents.some(e=>e.id===id)&&!w.pendingEvents.some(e=>e.id===id)&&!Object.values(w.knowledge).some(rows=>rows.some(k=>k.eventId===id))&&!archive.some(e=>e.id===id))throw Error('世界变化没有可追溯的直接原因，请先读取旧事件');
}
function change(w:WorldState,effect:WorldEffect,why:{refs:string[];reason:string;causes:string[]},state:KeeperState,pack:ScenarioPack):void {
  if(effect.kind==='set') {const e=entity(w,effect.entityId);assertProperty(e,effect.key,effect.value);const before=property(w,e.id,effect.key);if(before.known&&canonical(before.value)===canonical(effect.value))return;e.props[effect.key]=effect.value;emit(w,{kind:'change',entityIds:[e.id],before:{key:effect.key,...before},after:{key:effect.key,value:effect.value},...why,witnesses:[]});return;}
  const e=entity(w,effect.entityId);if(e.kind==='pc')throw Error('后台世界事件不能替PC选择移动');if(e.locationId!==effect.fromId)throw Error('后台移动起点已变化，计划失效');
  const destination=entity(w,effect.toId),carrying=e.kind==='object'&&destination.kind==='npc';
  if(carrying){if(inventoryOwner(w,effect.fromId))throw Error('后台不能无检定自动从PC身上夺取物品');if(worldPlace(w,e.id)!==worldPlace(w,destination.id))throw Error('NPC不在物品现场，不能隔空拿取');}
  else {if(destination.kind!=='place')throw Error('后台移动只能到已登记地点');const link=pathLinks(w,effect.fromId,effect.toId).find(l=>worldMatches(w,l.conditions));if(!link)throw Error('后台实体不能瞬移或穿过已阻断通路');}
  const before=e.locationId;e.locationId=effect.toId;w.arrivedAt[e.id]=w.nowSecond;worldPlace(w,e.id);
  if(e.id.startsWith('npc:')){const id=e.id.slice(4),scene=effect.toId.startsWith('place:')?effect.toId.slice(6):null;if(!scene||!pack.scenes.some(s=>s.id===scene)&&!state.extraScenes?.some(s=>s.id===scene))throw Error('NPC移动缺少可运行场景');state.npcLocations={...state.npcLocations,[id]:scene};}
  emit(w,{kind:'transfer',entityIds:[e.id,before,effect.toId],before,after:effect.toId,...why,witnesses:[]});
}
function validateTask(w:WorldState,t:WorldTask,state:KeeperState):void {
  if(t.status!=='pending'||t.startSecond!==w.nowSecond||t.dueSecond<t.startSecond)throw Error('计划必须从当前游戏时间开始且不能回写过去');
  validateTests(w,t.conditions);validateEffects(w,t.effects,t.dueSecond-t.startSecond);
  if(t.actorId){const a=entity(w,t.actorId);if(a.kind==='pc')throw Error('后台计划不能代替PC做决定');if(!['npc','animal'].includes(a.kind))throw Error('身体活动计划需要真实人物/动物，环境过程省略actorId');if(a.id.startsWith('npc:')&&(state.npcHealth?.[a.id.slice(4)]??1)<=0)throw Error('失能NPC不能执行新计划');
    if(Object.values(w.tasks).some(o=>o.status==='pending'&&o.actorId===t.actorId&&o.startSecond<t.dueSecond&&t.startSecond<o.dueSecond))throw Error('同一人物不能同时执行两个占用身体的计划');
    for(const basis of t.basis)if(basis.startsWith('world-event-')&&!w.knowledge[a.id]?.some(k=>k.eventId===basis))throw Error('NPC计划引用了它尚不知道的事件');
  }
  for(const e of t.effects){const subject=entity(w,e.entityId);if(e.kind==='relocate'){const carrying=subject.kind==='object'&&e.toId===t.actorId;if(!carrying&&t.actorId&&e.entityId!==t.actorId)throw Error('NPC计划不能偷偷替另一人物移动');}}
}
function reactions(w:WorldState,state:KeeperState,pack:ScenarioPack,cause:string):void {
  for(const rule of Object.values(w.rules)) {
    const active=worldMatches(w,rule.conditions),was=w.ruleActive[rule.id]??false;w.ruleActive[rule.id]=active;
    if(!active||was||rule.once&&w.ruleFired.includes(rule.id))continue;
    w.ruleFired.push(rule.id);const id=`reaction-${rule.id}-${w.revision}`;
    const task:WorldTask={id,startSecond:w.nowSecond,dueSecond:w.nowSecond+rule.delaySeconds,conditions:rule.conditions,effects:rule.effects,basis:[cause],refs:rule.refs,reason:rule.reason,status:'pending'};
    w.tasks[id]=task;
  }
}
/** Fixed effects only. Open NPC choices stay in the reviewed model transaction. */
export function advanceWorld(w:WorldState,toSecond:number,state:KeeperState,pack:ScenarioPack):void {
  if(!Number.isSafeInteger(toSecond)||toSecond<w.nowSecond)throw Error('世界游戏时间不能回拨');
  for(let steps=0;steps<256;steps++) {
    const task=Object.values(w.tasks).filter(t=>t.status==='pending'&&t.dueSecond<=toSecond).sort((a,b)=>a.dueSecond-b.dueSecond||a.id.localeCompare(b.id))[0];if(!task){w.nowSecond=toSecond;checkConstraints(w);return;}
    w.nowSecond=Math.max(w.nowSecond,task.dueSecond);
    const invalid=task.actorId?.startsWith('npc:')&&(state.npcHealth?.[task.actorId.slice(4)]??1)<=0||!worldMatches(w,task.conditions);
    if(invalid){task.status='cancelled';emit(w,{kind:'cancel',entityIds:task.effects.map(e=>e.entityId),causes:task.basis,refs:task.refs,reason:'计划执行条件已被实际事件改变',witnesses:[]});continue;}
    // Recheck spatial facts at execution, not merely when the plan was made.
    const staleMove=task.effects.some(e=>e.kind==='relocate'&&(entity(w,e.entityId).locationId!==e.fromId||(entity(w,e.entityId).kind==='object'&&e.toId===task.actorId?worldPlace(w,e.entityId)!==worldPlace(w,e.toId):!pathLinks(w,e.fromId,e.toId).some(l=>worldMatches(w,l.conditions)))));
    if(staleMove){task.status='cancelled';emit(w,{kind:'cancel',entityIds:task.effects.map(e=>e.entityId),causes:task.basis,refs:task.refs,reason:'行动对象已改变位置，原计划取消',witnesses:[]});continue;}
    const event=emit(w,{kind:'execute',entityIds:task.effects.map(e=>e.entityId),causes:task.basis,refs:task.refs,reason:task.reason,witnesses:[]});
    for(const e of task.effects)change(w,e,{refs:task.refs,reason:task.reason,causes:[event.id]},state,pack);task.status='done';reactions(w,state,pack,event.id);
  }
  throw Error('世界反应链超出单次预算，未跳过中间副作用');
}
export function seedWorld(state:KeeperState,pack:ScenarioPack):WorldState {
  const w=emptyWorld(Math.round(state.elapsedMinutes*60));
  for(const s of [...pack.scenes,...state.extraScenes??[]])w.entities[`place:${s.id}`]={id:`place:${s.id}`,kind:'place',name:s.name,props:{},refs:s.refs,origin:'host'};
  for(const s of [...pack.scenes,...state.extraScenes??[]])for(const to of [...s.exits,...state.connections?.[s.id]??[]]){const id=`path:${s.id}:${to}`;w.links[id]={id,fromId:`place:${s.id}`,toId:`place:${to}`,seconds:0,bidirectional:false,conditions:[],refs:s.refs};}
  for(const p of state.players)w.entities[`pc:${p.userId}`]={id:`pc:${p.userId}`,kind:'pc',name:p.name,locationId:`place:${p.sceneId}`,props:{},refs:[],origin:'host'};
  for(const n of pack.npcs)w.entities[`npc:${n.id}`]={id:`npc:${n.id}`,kind:'npc',name:n.name,locationId:`place:${state.npcLocations?.[n.id]??n.sceneId}`,props:{},refs:n.refs,origin:'host'};
  for(const e of pack.world?.entities??[]){if(w.entities[e.id]||!e.id.startsWith('world-')||e.kind==='pc')throw Error('世界初始实体需要world-前缀且不能与宿主实体ID冲突或伪造PC');for(const [k,v] of Object.entries(e.props))assertProperty(e,k,v);w.entities[e.id]=structuredClone(e);}
  for(const p of state.players)for(const [i,name] of p.inventory.entries()){const id=`inventory:${p.userId}:${i}`;if(w.entities[id])throw Error('世界实体占用了宿主物品ID');w.entities[id]={id,kind:'object',name,locationId:`pc:${p.userId}`,props:{},refs:[],origin:'host'};}
  for(const l of pack.world?.links??[])putLink(w,l);
  for(const r of pack.world?.rules??[]){validateTests(w,r.conditions);validateEffects(w,r.effects,r.delaySeconds);w.rules[r.id]=structuredClone(r);}
  for(const t of pack.world?.tasks??[]){validateTask(w,t,state);validateBasis(w,t,new Set(pack.sources.map(s=>s.id)),[]);w.tasks[t.id]=structuredClone(t);}
  for(const c of pack.world?.constraints??[]){validateTests(w,c.when);validateTests(w,c.requires);w.constraints[c.id]=structuredClone(c);}
  for(const e of Object.values(w.entities))worldPlace(w,e.id);
  for(const e of Object.values(w.entities))w.arrivedAt[e.id]=w.nowSecond;
  checkConstraints(w);reactions(w,state,pack,'world-initial-state');
  return w;
}
function validateBasis(w:WorldState,t:WorldTask,refs:Set<string>,archive:WorldEvent[]):void {if(!t.basis.length)throw Error('世界计划必须有已知依据');for(const id of t.basis){if(refs.has(id))continue;if(!w.lastEvents.some(e=>e.id===id)&&!w.pendingEvents.some(e=>e.id===id)&&!archive.some(e=>e.id===id))throw Error('世界计划引用了不存在的依据');if(t.actorId&&!w.knowledge[t.actorId]?.some(k=>k.eventId===id))throw Error('NPC计划引用了它尚不知道的事件');}}
/** Preparation-time validation uses no invented PC and does not execute or commit a future. */
export function validateWorldSeed(pack:ScenarioPack):void {if(!pack.world)return;const state={elapsedMinutes:0,players:[],npcLocations:{}} as unknown as KeeperState,w=seedWorld(state,pack);advanceWorld(w,0,state,pack);}
export function applyWorldCommand(w:WorldState,c:WorldCommand,state:KeeperState,pack:ScenarioPack,input:KeeperInput,validRefs:Set<string>,archive:WorldEvent[]=[]):void {
  validateRefs(c.refs,validRefs);const causes=c.causes?.length?c.causes:[input.id];causesExist(w,causes,input.id,archive);const why={refs:c.refs,reason:c.reason,causes};
  const awake=(id:string)=>{const e=entity(w,id);if(e.kind==='pc'){const p=state.players.find(p=>`pc:${p.userId}`===id);if(!p||p.hp<=0||p.conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥'].includes(c)))throw Error('失能者不能主动观察、发言或获得新知情');}else if(e.kind==='npc'&&id.startsWith('npc:')&&(state.npcHealth?.[id.slice(4)]??1)<=0)throw Error('失能NPC不能观察或获得新知情');};
  if(c.kind==='inspect')c.observers.forEach(awake);
  if(c.kind==='notice'){awake(c.speakerId);c.listeners.forEach(awake);}
  if(input.kind==='world'&&c.kind==='transfer'&&(inventoryOwner(w,c.fromId)||inventoryOwner(w,c.toId)))throw Error('本轮幕后事务不支持替失能PC转交或拿取物品');
  if(input.kind==='world'&&c.kind==='set'&&entity(w,c.entityId).kind==='pc')throw Error('幕后事务不能修改PC的选择或感受');
  if(c.kind==='create') {const e=structuredClone(c.entity);if(!e.id.startsWith('world-')||w.entities[e.id]||e.kind==='pc')throw Error('新世界实体必须唯一world-前缀且不能伪造PC');if(e.locationId&&inventoryOwner(w,e.locationId))throw Error('新建实体不能凭空添加PC持有资源；先登记现场再真实转交');for(const [key,value] of Object.entries(e.props))assertProperty(e,key,value);validateRefs(e.refs,validRefs);e.origin='runtime';w.entities[e.id]=e;worldPlace(w,e.id);emit(w,{kind:'create',entityIds:[e.id],after:e,...why,witnesses:[]});}
  else if(c.kind==='set') {const previous=property(w,c.entityId,c.key);if(previous.known!==c.expected.known||previous.known&&(!own(c.expected,'value')||canonical(previous.value)!==canonical(c.expected.value)))throw Error('世界旧值已不匹配，不能把未知当否定或覆盖已有事实');change(w,{kind:'set',entityId:c.entityId,key:c.key,value:c.value},why,state,pack);}
  else if(c.kind==='transfer') {const object=entity(w,c.objectId);if(object.kind!=='object'||object.locationId!==c.fromId)throw Error('物件不在声称的原处，不能复制或隔空取走');const destination=entity(w,c.toId);if(!['place','object','pc','npc'].includes(destination.kind))throw Error('目的实体不能持有物品');if(!worldPlace(w,c.fromId)||worldPlace(w,c.fromId)!==worldPlace(w,destination.id))throw Error('物品转交双方不在同一地点');const owner=inventoryOwner(w,c.fromId);if(owner&&owner!==input.actorId)throw Error('不能擅自取走另一PC的物品');const before=object.locationId;object.locationId=c.toId;worldPlace(w,object.id);syncInventory(w,state);emit(w,{kind:'transfer',entityIds:[object.id,c.fromId,c.toId],before,after:c.toId,...why,witnesses:[]});}
  else if(c.kind==='link') {if(w.links[c.link.id]&&!c.link.id.startsWith('path:'))throw Error('已有通路不能无因重建');entity(w,c.link.fromId);entity(w,c.link.toId);validateRefs(c.link.refs,validRefs);putLink(w,c.link);emit(w,{kind:'change',entityIds:[c.link.fromId,c.link.toId],after:c.link,...why,witnesses:[]});}
  else if(c.kind==='reaction') {if(w.rules[c.rule.id])throw Error('已冻结因果规则不能临场改写');validateRefs(c.rule.refs,validRefs);validateTests(w,c.rule.conditions);validateEffects(w,c.rule.effects,c.rule.delaySeconds);w.rules[c.rule.id]=structuredClone(c.rule);emit(w,{kind:'plan',entityIds:c.rule.effects.map(e=>e.entityId),after:c.rule,...why,witnesses:[]});}
  else if(c.kind==='plan') {if(w.tasks[c.task.id])throw Error('计划ID重复');validateTask(w,c.task,state);validateRefs(c.task.refs,validRefs);validateBasis(w,c.task,validRefs,archive);w.tasks[c.task.id]=structuredClone(c.task);emit(w,{kind:'plan',entityIds:c.task.effects.map(e=>e.entityId),after:c.task,...why,witnesses:[]});}
  else if(c.kind==='cancel') {const task=w.tasks[c.taskId];if(!task||task.status!=='pending')throw Error('没有可取消的待执行计划');task.status='cancelled';emit(w,{kind:'cancel',entityIds:task.effects.map(e=>e.entityId),...why,witnesses:[]});}
  else if(c.kind==='inspect') {const subject=entity(w,c.entityId);for(const id of c.observers){const observer=entity(w,id);if(observer.kind==='pc'&&playerId(id)!==input.actorId)throw Error('不能替其他PC主动检视');if(worldPlace(w,id)!==worldPlace(w,subject.id))throw Error('不能从别处直接看见当前实体');}emit(w,{kind:'notice',entityIds:[subject.id],after:Object.fromEntries(c.keys.map(key=>[key,property(w,subject.id,key)])),...why,witnesses:c.observers});}
  else {const speaker=entity(w,c.speakerId);if(speaker.kind==='pc'&&playerId(speaker.id)!==input.actorId)throw Error('不能替其他PC发言或分享知识');const event=w.lastEvents.find(e=>e.id===c.eventId)??w.pendingEvents.find(e=>e.id===c.eventId)??archive.find(e=>e.id===c.eventId);if(!event)throw Error('请先读取实际事件，再传播或推断');if(!w.knowledge[speaker.id]?.some(k=>k.eventId===c.eventId)&&!event.witnesses.includes(speaker.id)&&c.mode!=='witness')throw Error('人物不能传播自己不知道的事件');for(const id of c.listeners){entity(w,id);if(!canTell(w,speaker.id,id))throw Error('未登记通信通道，不能跨地点直接得知消息');if(c.mode==='witness'&&!event.present?.includes(id))throw Error('不能把后来抵达写成当时目击');w.knowledge[id]=[...w.knowledge[id]??[],{eventId:c.eventId,mode:c.mode,fromId:speaker.id,...(c.conclusion?{conclusion:c.conclusion}:{})}];}emit(w,{kind:'notice',entityIds:[speaker.id,...c.listeners],after:{eventId:c.eventId,mode:c.mode,conclusion:c.conclusion},...why,witnesses:c.listeners});}
  if(Object.keys(w.entities).length>10000||Object.keys(w.tasks).length>10000)throw Error('世界实体或计划超过预算，未丢弃已有事实');
  reactions(w,state,pack,w.lastEvents.at(-1)?.id??input.id);advanceWorld(w,w.nowSecond,state,pack);checkConstraints(w);
}
/** Bind existing character/location authority, never maintain a second HP/SAN card. */
export function syncWorld(w:WorldState,state:KeeperState,pack:ScenarioPack,inputId:string):void {
  for(const s of [...pack.scenes,...state.extraScenes??[]])if(!w.entities[`place:${s.id}`])w.entities[`place:${s.id}`]={id:`place:${s.id}`,kind:'place',name:s.name,props:{},refs:s.refs,origin:'host'};
  for(const s of [...pack.scenes,...state.extraScenes??[]])for(const to of [...s.exits,...state.connections?.[s.id]??[]])if(!pathLinks(w,`place:${s.id}`,`place:${to}`).length){const id=`path:${s.id}:${to}`;w.links[id]={id,fromId:`place:${s.id}`,toId:`place:${to}`,seconds:0,bidirectional:false,conditions:[],refs:s.refs};}
  for(const [id,scene] of [...state.players.map(p=>[`pc:${p.userId}`,p.sceneId]),...pack.npcs.map(n=>[`npc:${n.id}`,state.npcLocations?.[n.id]??n.sceneId])]){const e=entity(w,id),to=`place:${scene}`;if(e.locationId===to)continue;const before=e.locationId;
    const available=pathLinks(w,before,to).filter(l=>worldMatches(w,l.conditions));if(!available.length)throw Error('世界中的通路已阻断，不能用场景移动旁路');
    if(Math.min(...available.map(l=>l.seconds))>w.nowSecond-(w.arrivedAt[id]??w.nowSecond))throw Error('实际经过时间不足已登记最短行程；先处理真实行程时间');
    if(Object.values(w.tasks).some(t=>t.status==='pending'&&t.actorId===id))throw Error('人物仍有占用身体的世界计划；改变行动前先记录取消及原因');
    e.locationId=to;w.arrivedAt[id]=w.nowSecond;emit(w,{kind:'host',entityIds:[id],before,after:to,causes:[inputId],refs:e.refs,reason:'已提交的宿主场景行动',witnesses:[]});}
}
export function worldContext(w:WorldState|undefined,sceneIds:string[],actorId:number) {
  if(!w)return {available:false};const places=new Set(sceneIds.map(id=>`place:${id}`));const relevant=Object.values(w.entities).filter(e=>e.id===`pc:${actorId}`||places.has(worldPlace(w,e.id)??''));
  const near=new Set(relevant.map(e=>e.id));for(const rule of Object.values(w.rules))if(rule.effects.some(e=>near.has(e.entityId)))for(const c of rule.conditions)near.add(c.entityId);
  const selected:WorldEntity[]=[];let chars=0;for(const e of [...relevant,...Object.values(w.entities).filter(e=>near.has(e.id)&&!relevant.includes(e))]){const size=JSON.stringify(e).length;if(selected.length>=40||chars+size>14000)continue;selected.push(e);chars+=size;}
  const bounded=<T>(rows:T[],max:number)=>{const selected:T[]=[];let used=0;for(const row of rows){const size=JSON.stringify(row).length;if(used+size>max)continue;selected.push(row);used+=size;}return selected;};
  const ids=new Set(selected.map(e=>e.id));return {schema:w.schema,revision:w.revision,nowSecond:w.nowSecond,entities:selected,entityCount:Object.keys(w.entities).length,omittedEntities:Object.keys(w.entities).length-selected.length,links:bounded(Object.values(w.links).filter(l=>ids.has(l.fromId)||ids.has(l.toId)).slice(0,30),4000),rules:bounded(Object.values(w.rules).filter(r=>r.effects.some(e=>ids.has(e.entityId))).slice(0,12),4000),constraints:bounded(Object.values(w.constraints??{}).filter(c=>c.when.some(e=>ids.has(e.entityId))).slice(0,12),4000),tasks:bounded(Object.values(w.tasks).filter(t=>t.status==='pending').sort((a,b)=>a.dueSecond-b.dueSecond).slice(0,12),4000),knowledge:Object.fromEntries(bounded(Object.entries(w.knowledge).filter(([id])=>ids.has(id)).map(([id,k])=>[id,k.slice(-12)] as const),4000)),recentEvents:bounded(w.lastEvents.slice(-12).reverse(),8000).reverse(),archive:'Selections are bounded; omitted rows remain in the durable world/journal and can be read explicitly.'};
}
