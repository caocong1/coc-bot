import { Database } from 'bun:sqlite';
import { migrateCoreSchema } from '../../src/storage/Database';
import type { AIClient } from '../../src/ai/client/AIClient';
import type { VisionMessage } from '../../src/ai/client/DashScopeClient';
import type { KeeperInput, KeeperProposal, KeeperState } from '../../src/keeper/types';
import { KeeperStore } from '../../src/keeper/store';
import { DEMO_SCENARIO, demoCharacter } from '../../src/keeper/demo';
import { snapshotPC } from '../../src/keeper/rules';

export function fixture(path=':memory:') {
  const db=new Database(path);migrateCoreSchema(db);const store=new KeeperStore(db);
  const hash=store.putPack(DEMO_SCENARIO);
  const state:KeeperState={schema:1,id:'keeper-test',groupId:990001,roomId:null,ownerId:101,scenarioId:hash,status:'running',version:0,players:[snapshotPC(demoCharacter(101),'hall'),snapshotPC(demoCharacter(102,1),'hall')],facts:[],elapsedMinutes:0,clocks:{flood:0,echo:0},npcNotes:{},openThreads:[],offers:{},sanityExposures:[],beats:[],endingId:null};
  return {db,store,state,pack:DEMO_SCENARIO};
}
export function input(id='input-1',text='我向守夜员出示停播令，问他今晚有没有异常。',kind:KeeperInput['kind']='action',actorId=101):KeeperInput {
  return {id,text,kind,actorId,createdAt:'2026-11-06T00:00:00.000Z'};
}
export function proposal(operations:KeeperProposal['operations']=[],usedReceiptIds:string[]=[]):KeeperProposal {
  return {beat:{kind:'interaction',tension:1,reason:'玩家在安全门厅与守夜员交流，给角色对话空间。',spotlight:[101]},operations,usedReceiptIds,continuity:'依照玩家已经声明的行动回应。'};
}
export class ScriptAI implements AIClient {
  calls:Array<{model:string;system:string;payload:any}>=[];
  constructor(public respond:(system:string,payload:any,model:string)=>unknown|Promise<unknown>){}
  async chat(model:string,messages:VisionMessage[]):Promise<string> {
    const system=String(messages[0].content);const payload=JSON.parse(String(messages[1].content));
    this.calls.push({model,system,payload});
    const result=await this.respond(system,payload,model);return typeof result==='string'?result:JSON.stringify(result);
  }
  async streamChat():Promise<void>{throw new Error('not used');}
  async embed():Promise<number[][]>{throw new Error('not used');}
  async generateImage():Promise<string>{throw new Error('not used');}
  async optimizeImagePrompt():Promise<string>{throw new Error('not used');}
}
export function happyAI() {
  return new ScriptAI((system,payload)=>{
    if(system.includes('独立的 CoC 主持验收者'))return {approved:true,issues:[]};
    if(system.includes('桌面的叙述者'))return {text:payload.input.kind==='opening'?'门厅里的守夜员抬起头，看看你手中的公文。雨还在下。':'守夜员把门边的椅子往里挪了挪，示意你接着说。'};
    return {tool:'propose',args:proposal([],payload.receipts.map((r:any)=>r.id))};
  });
}
export function acknowledge(output:{delivery?:{acknowledge:(key:string)=>void};text:string|null;privateMessages?:unknown[]}) {
  if(output.text)output.delivery?.acknowledge('public');
  output.privateMessages?.forEach((_,i)=>output.delivery?.acknowledge(`private:${i}`));
}
