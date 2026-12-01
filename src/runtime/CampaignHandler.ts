/** Transport/lobby compatibility facade. All new sessions run the Keeper harness. */
import { KeeperRuntime, message, type KeeperRuntimeOptions } from '../keeper/runtime';
import type { KeeperOutput } from '../keeper/types';
export type CampaignOutput = KeeperOutput;
export type CampaignHandlerOptions = KeeperRuntimeOptions;

export class CampaignHandler extends KeeperRuntime {
  handlePlayerMessage(groupId:number,userId:number,_displayName:string,text:string,onThinking?:()=>void,messageId?:string):Promise<CampaignOutput> {
    return this.input(groupId,userId,text,'action',messageId,onThinking);
  }
  handleForceKP(groupId:number,userId:number,_displayName:string,text:string,onThinking?:()=>void):Promise<CampaignOutput> {
    return this.input(groupId,userId,text||'请根据当前情况回应；若应等待同伴就等待。','action',undefined,onThinking);
  }
  async handleDiceResult(_groupId:number,_userId:number,_displayName:string,_text:string,_onThinking?:()=>void):Promise<CampaignOutput> {
    return {text:null,images:[]};
  }
  async handleSceneCommand(_groupId:number,_userId:number,_displayName:string,_args:string[],_onThinking?:()=>void):Promise<CampaignOutput> {
    return message('分线由你描述调查员想去哪里，Keeper 按场景连接与行程处理；无需手工切换频道。');
  }
  loadScenario(_groupId:number,_filename:string):string {
    return '新内核在开团前完整备团。请先在房间选择剧本并全员准备；进行中不能替换剧本真相。';
  }
}
