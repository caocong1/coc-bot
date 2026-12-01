import type { AIClient } from '../ai/client/AIClient';
import type { VisionMessage } from '../ai/client/DashScopeClient';
import type { FeatureId } from '../ai/providers/types';

export interface KeeperCallScope {groupId:number;sessionId?:string;turnId?:string;signal?:AbortSignal;phase?:string;effort?:'low'|'medium'|'high'}
export interface KeeperModelAttempt {feature:FeatureId;engine:'swe'|'codex';model:string;groupId:number;sessionId?:string;turnId?:string;phase?:string;effort?:'low'|'medium'|'high';fallback:boolean;startedAt:number;durationMs:number;ok:boolean;error?:string;stages?:Record<string,number>;reused?:boolean}
export type KeeperModelClient=AIClient&{
  keeperProtocol?:'transaction';
  keeperChat?:(feature:FeatureId,messages:VisionMessage[],scope?:KeeperCallScope)=>Promise<string>;
  keeperAttempts?:(scope:KeeperCallScope)=>KeeperModelAttempt[];
};
/** AIRouterClient.chat intentionally ignores the legacy model argument; use its feature API. */
export function keeperChat(ai:KeeperModelClient,model:string,feature:FeatureId,messages:VisionMessage[],scope?:KeeperCallScope):Promise<string> {
  scope?.signal?.throwIfAborted();
  if(ai.keeperChat)return ai.keeperChat(feature,messages,scope);
  const routed=ai as AIClient&{featureChat?:(feature:FeatureId,messages:VisionMessage[])=>Promise<string>};
  return routed.featureChat?routed.featureChat(feature,messages):ai.chat(model,messages);
}
