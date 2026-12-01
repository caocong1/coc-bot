/** Model/host turns, including failures; preflight rejections are counted separately. */
export function keeperReachedTurnIds(turns:Array<{id:string;status:string;trace_json:string}>,calls:Array<{turnId?:string;phase?:string}>):Set<string> {
  const ids=new Set(turns.filter(t=>t.status==='committed'||JSON.parse(t.trace_json).some((e:any)=>e.modelAttempt||e.phase?.startsWith('transaction'))).map(t=>t.id));
  // A transport/isolation probe can fail before the model adapter writes its
  // first attempt. The measured host call is still a real failed Keeper turn.
  for(const call of calls)if(call.turnId&&!call.phase?.startsWith('evaluation-'))ids.add(call.turnId);
  return ids;
}
export function keeperLatencyValues(entries:any[],reachedKeeper:ReadonlySet<string>,sessionId:string):number[] {
  return entries.filter(t=>{
    if(t.kind==='opening'||typeof t.durationMs!=='number')return false;
    const id=t.turnId??t.input?.id??(Number.isInteger(t.index)?`keeper-input:${sessionId}:${t.kind==='accept'?'accept':'long'}-${t.index}`:undefined);
    return t.committed===true||!!id&&reachedKeeper.has(id);
  }).map(t=>t.durationMs).sort((a,b)=>a-b);
}
