import { applyScenarioPatches, expandScenarioWire } from '../../src/keeper/scenario';
import { json, record, exact } from '../../src/keeper/validation';

/** Rebuild the actual draft, rather than mistaking a repair response for a scenario. */
export function replayPreparationDraft(calls:Array<{feature:string;ok:boolean;output?:string}>,base?:Record<string,unknown>):Record<string,unknown>|undefined {
  let candidate=base?expandScenarioWire(base):undefined;
  for(const call of calls) {
    if(call.feature!=='kp.opening'||!call.ok||!call.output)continue;
    try {
      const value=record(json(call.output));
      if(Object.hasOwn(value,'patches')){exact(value,['patches']);if(candidate)candidate=expandScenarioWire(applyScenarioPatches(candidate,value.patches));}
      else if(typeof value.id==='string')candidate=expandScenarioWire(value);
    }catch{/* Failed patch attempts do not replace the preceding original. */}
  }
  return candidate;
}
