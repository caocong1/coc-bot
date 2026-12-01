import type { KeeperState, ScenarioPack } from './types';

/** Candidate provenance only; the Keeper still decides whether the walk was concurrent. */
export function parallelJourneys(state:KeeperState,actorId:number,origin=state.players.find(p=>p.userId===actorId)?.sceneId) {
  return (state.journeys??[]).filter(j=>j.actorId!==actorId&&j.from===origin&&j.to!==origin&&(state.actorVersions?.[String(actorId)]??0)<=j.version-1);
}

export function clockTime(state:KeeperState,pack:ScenarioPack,minutes:number) {
  const clocks={...state.clocks},clockMinutes={...state.clockMinutes};
  for(const c of pack.clocks)if(c.everyMinutes&&(state.clockActive?.[c.id]??c.startsActive!==false)) {
    const before=clockMinutes[c.id]??(c.startsActive===false?0:state.elapsedMinutes),after=Math.round((before+minutes)*60)/60;
    clocks[c.id]=Math.min(c.segments,(clocks[c.id]??0)+Math.floor(after/c.everyMinutes)-Math.floor(before/c.everyMinutes));clockMinutes[c.id]=after;
  }
  return {clocks,clockMinutes};
}

/** Source-approved physical rates run on game time, including when nobody is looking. Never revive the dead. */
export function regenerateNPCs(state:KeeperState,pack:ScenarioPack,minutes:number):Pick<KeeperState,'npcHealth'|'npcRegeneration'> {
  const profiles=pack.npcs.filter(n=>n.combat?.regeneration);if(!profiles.length)return {};
  if(!Number.isFinite(minutes)||minutes<0)throw Error('再生需要非负的实际游戏时间');
  const health={...state.npcHealth},anchors={...state.npcRegeneration},end=state.elapsedMinutes+minutes;
  for(const npc of profiles){
    const profile=npc.combat!,rate=profile.regeneration!,hp=health[npc.id]??profile.hp;
    if(hp<=0||hp>=profile.hp){delete anchors[npc.id];continue;}
    const anchor=anchors[npc.id]??state.elapsedMinutes;
    if(!Number.isFinite(anchor)||anchor>state.elapsedMinutes+1e-7)throw Error('NPC再生时点不合法');
    const ticks=Math.floor(((end-anchor)*60+1e-7)/rate.everySeconds);
    if(ticks>0)health[npc.id]=Math.min(profile.hp,hp+ticks*rate.hp);
    if((health[npc.id]??hp)>=profile.hp)delete anchors[npc.id];else anchors[npc.id]=anchor+ticks*rate.everySeconds/60;
  }
  return {npcHealth:health,npcRegeneration:anchors};
}
export function advanceTime(state:KeeperState,minutes:number):void {
  const day=Math.floor(state.elapsedMinutes/1440);state.elapsedMinutes=Math.round((state.elapsedMinutes+minutes)*60)/60;
  if(Math.floor(state.elapsedMinutes/1440)>day)for(const p of state.players){p.sanDayStart=p.san;p.sanDayLoss=0;}
  for(const p of state.players)if(p.insanity?.temporaryUntil!==null&&p.insanity?.temporaryUntil!==undefined&&state.elapsedMinutes>=p.insanity.temporaryUntil&&!p.insanity.remainingRounds){p.conditions=p.conditions.filter(c=>c!=='临时疯狂基础期');delete p.insanity;}
}
