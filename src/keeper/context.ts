import type { KeeperState, ScenarioPack } from './types';
import { worldContext } from './world/kernel';
import { parallelJourneys } from './time';

/** Context selection is explicit; authoritative rows are never summarized away or deleted. */
export function recentWithin<T>(items:T[],maxChars:number):T[] {
  const selected:T[]=[];let chars=0;
  for(let i=items.length-1;i>=0;i--) {
    const size=JSON.stringify(items[i]).length;
    if(chars+size>maxChars)continue;
    selected.unshift(items[i]);chars+=size;
  }
  return selected;
}
export function contextState(state:KeeperState,actorId:number) {
  const facts=recentWithin(state.facts,14_000);
  return {...state,facts,factCount:state.facts.length,omittedFactCount:state.facts.length-facts.length,
    journeys:parallelJourneys(state,actorId),
    ...(state.world?{world:worldContext(state.world,[...new Set(state.players.map(p=>p.sceneId))],actorId)}:{}),
    players:state.players.map(p=>p.userId===actorId?p:{userId:p.userId,name:p.name,characterId:p.characterId,sceneId:p.sceneId,hp:p.hp,hpMax:p.hpMax,san:p.san,armor:p.armor,conditions:p.conditions}),
    extraScenes:state.extraScenes?.map(s=>({id:s.id,name:s.name,exits:s.exits,refs:s.refs})),
    beats:state.beats.slice(-12),
  };
}
export function contextScenario(pack:ScenarioPack,state:KeeperState) {
  const {sources,...scenario}=pack;
  const locations=new Set(state.players.map(p=>p.sceneId));
  return {...scenario,
    ...(pack.world?{world:{entityCount:pack.world.entities.length,ruleCount:pack.world.rules.length,taskCount:pack.world.tasks.length,authority:'immutable-seed; current world is in state.world; read omitted entities explicitly'}}:{}),
    sourceDirectory:sources.map(s=>({id:s.id,document:s.document})),
    scenes:pack.scenes.map(s=>locations.has(s.id)?s:{id:s.id,name:s.name,exits:s.exits,refs:s.refs}),
    clues:pack.clues.map(c=>locations.has(c.sceneId)?c:{id:c.id,sceneId:c.sceneId,revelationId:c.revelationId,requiresCheck:c.requiresCheck,refs:c.refs}),
    npcs:pack.npcs.map(n=>locations.has(state.npcLocations?.[n.id]??n.sceneId)?n:{id:n.id,name:n.name,sceneId:state.npcLocations?.[n.id]??n.sceneId,refs:n.refs}),
  };
}
