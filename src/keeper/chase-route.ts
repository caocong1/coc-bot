import type {KeeperInput,KeeperOperation,KeeperState,ScenarioPack} from './types';
import {validateScenario} from './scenario';
import {validateFormula} from './rules';

/** Append a grounded drawing window; never change the world already crossed. */
export function extendChase(state:KeeperState,pack:ScenarioPack,input:KeeperInput,op:Extract<KeeperOperation,{type:'chase_extend'}>):void {
  const chase=state.chase,current=chase?.route??pack.chases?.find(r=>r.id===chase?.routeId);
  if(!chase||!current||chase.routeId!==op.routeId||current.length!==op.fromLength)throw Error('路线延伸须绑定当前routeId与实际fromLength，不能重建或改写旧段');
  if((chase.extensions?.length??0)>=64)throw Error('本次追逐延伸记录预算已满');
  const suffix=validateScenario({...pack,chases:[op.route]}).pack.chases![0];
  if(!suffix.id.startsWith('live-')||suffix.id===current.id||chase.extensions?.some(e=>e.id===suffix.id))throw Error('新增路段需要唯一live-前缀ID，不冒充或覆盖原件');
  const offset=current.length,length=offset+suffix.length,front=Math.max(offset,...chase.participants.map(p=>p.position));
  if(length>1_000_000)throw Error('累计路线位置超过预算');
  const obstacles=suffix.obstacles.map(o=>({...o,at:o.at+offset})),escapeAt=suffix.escapeAt.map(p=>p+offset),shortcuts=suffix.shortcuts?.map(s=>({...s,from:s.from+offset,to:s.to+offset}));
  if(obstacles.some(o=>o.at<=front)||escapeAt.some(p=>p<=front)||shortcuts?.some(s=>s.from<front))throw Error('不能在已有参与者已经走过或正站的位置补入新险境、出口或捷径');
  const ids=new Set(current.obstacles.map(o=>o.id));for(const o of obstacles){if(ids.has(o.id))throw Error('新险境ID不能覆盖已有障碍或重复');ids.add(o.id);validateFormula(o.damage);}
  if(current.obstacles.length+obstacles.length>128||(current.shortcuts?.length??0)+(shortcuts?.length??0)>128||current.escapeAt.length+escapeAt.length>128)throw Error('累计追逐细节超过预算');
  chase.route={...structuredClone(current),length,refs:[...new Set([...current.refs,...suffix.refs])],obstacles:[...structuredClone(current.obstacles),...obstacles],escapeAt:[...current.escapeAt,...escapeAt],shortcuts:[...structuredClone(current.shortcuts??[]),...shortcuts??[]]};
  chase.routeOrigin='runtime';for(const o of obstacles)if(o.hp!==undefined)chase.barrierHp[o.id]=o.hp;
  (chase.extensions??=[]).push({id:suffix.id,fromLength:offset,length,refs:suffix.refs,reason:op.reason,turnId:input.id});
}
