import { exact,integer,oneOf,str,strings } from '../validation';
import { worldPlace } from './kernel';
import type { WorldState } from './types';

/** Keeper-only reads. Reading state does not create any character perception. */
export function readWorldCurrent(w:WorldState,request:Record<string,unknown>) {
  const take=<T>(input:unknown,rows:Record<string,T>,max=12):T[]=>input===undefined?[]:strings(input,'world IDs',max).map(id=>{if(!Object.hasOwn(rows,id))throw Error(`本团世界记录不存在：${id}`);return rows[id];});
  const entities=take(request.entityIds,w.entities,16),keys=request.keys===undefined?undefined:strings(request.keys,'world property keys',20);
  const worldEntities=entities.map(e=>keys?{...e,props:Object.fromEntries(keys.filter(k=>Object.hasOwn(e.props,k)).map(k=>[k,e.props[k]])),unknownProperties:keys.filter(k=>!Object.hasOwn(e.props,k)),omittedPropertyCount:Object.keys(e.props).filter(k=>!keys.includes(k)).length}:e);
  let worldDirectory:unknown;
  if(request.directory!==undefined){const d=exact(request.directory,['locationId','kind','query','offset']),location=d.locationId===undefined?undefined:str(d.locationId,'world location',120),kind=d.kind===undefined?undefined:oneOf(d.kind,['place','npc','pc','object','weather','animal','plant','process']),query=d.query===undefined?'':str(d.query,'world name',120).toLowerCase(),offset=integer(d.offset??0,0,10000);
    if(location&&!w.entities[location])throw Error('目录地点/容器不存在');
    const rows=Object.values(w.entities).filter(e=>(!location||(w.entities[location].kind==='place'?worldPlace(w,e.id)===location:e.locationId===location))&&(!kind||e.kind===kind)&&(!query||e.name.toLowerCase().includes(query)));
    worldDirectory={total:rows.length,offset,rows:rows.slice(offset,offset+20).map(({id,kind,name,locationId})=>({id,kind,name,locationId}))};
  }
  const result={worldEntities,worldTasks:take(request.taskIds,w.tasks),worldRules:take(request.ruleIds,w.rules),worldLinks:take(request.linkIds,w.links),worldConstraints:take(request.constraintIds,w.constraints??{}),worldDirectory};
  if(JSON.stringify(result).length>24000)throw Error('当前世界读取超过24000字符，请减少ID或指定keys；未截断记录');
  return result;
}
