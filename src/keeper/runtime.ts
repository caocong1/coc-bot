import { createHash, randomUUID } from 'crypto';
import type { Database } from 'bun:sqlite';
import type { AIClient } from '../ai/client/AIClient';
import type { CampaignAIConfig } from '../ai/client/createAIRuntime';
import type { CharacterStore } from '../commands/sheet/CharacterStore';
import type { ModeResolver } from '../runtime/ModeResolver';
import type { KeeperInput, KeeperOutput, KeeperState, KeeperTurn, InputKind, ScenarioPack } from './types';
import { KeeperStore } from './store';
import { KeeperHarness, type HarnessOptions } from './harness';
import { compileScenario, COMPILER_PROMPT, SCENARIO_REVIEW_PROMPT, loadModuleSources, validateScenario } from './scenario';
import { demoCharacter, DEMO_SCENARIO } from './demo';
import { snapshotPC, validatePlayerChoice } from './rules';
import { visibleView } from './reducer';
import { canonical } from './validation';
import type { KeeperPlayerView } from '../shared/types/Keeper';
import { moduleImageIds, verifyHandout } from './handouts';
import { needsWorldTurn } from './aftermath';
import {KEEPER_QUALITY} from './policy';
import {KeeperWaitingNarrator,type WaitingLease,type WaitingOptions,type WaitingTransport} from './waiting';
import type {KeeperModelClient} from './model';

export interface KeeperRuntimeOptions {
  db:Database;aiClient:AIClient;aiConfig:CampaignAIConfig;store:CharacterStore;modeResolver:ModeResolver;
  defaultTemplateId?:string; harness?:Partial<HarnessOptions>;
}
export const message=(text:string):KeeperOutput=>({text,images:[],plainText:true});
export class KeeperRuntime {
  readonly store:KeeperStore;
  private harness:KeeperHarness;
  private tails=new Map<number,Promise<unknown>>();
  private starts=new Set<number>();
  private delivery?: (groupId:number,output:KeeperOutput)=>Promise<void>;
  private waiting?:KeeperWaitingNarrator;
  private activeRuns=new Map<number,{controller:AbortController;waiting?:WaitingLease}>();
  constructor(private options:KeeperRuntimeOptions) {
    this.store=new KeeperStore(options.db);
    this.harness=new KeeperHarness(options.aiClient,this.store,{model:options.aiConfig.chatModel,reviewModel:options.aiConfig.guardrailModel,...options.harness});
    for(const state of this.store.running())options.modeResolver.setGroupMode(state.groupId,'campaign',state.id);
  }
  getSession(groupId:number):KeeperState|undefined {return this.store.active(groupId)??undefined;}
  setDelivery(delivery:(groupId:number,output:KeeperOutput)=>Promise<void>):void {this.delivery=delivery;}
  setWaitingPresentation(ai:KeeperModelClient,transport:WaitingTransport,options:WaitingOptions={}):void {
    if(this.waiting)throw Error('等待旁白已配置');
    this.waiting=new KeeperWaitingNarrator(this.store,ai,transport,options);
    void this.waiting.recover().catch(error=>console.warn('[Keeper] 等待旁白旧回执清理失败',error));
  }
  async stopWaiting():Promise<void>{await this.waiting?.close();}
  private cancelRun(groupId:number,reason:string):void {const run=this.activeRuns.get(groupId);run?.controller.abort(Error(reason));void run?.waiting?.finish();}
  private async emit(groupId:number,output:KeeperOutput):Promise<KeeperOutput> {
    if(!this.delivery)return output;
    try {await this.delivery(groupId,output);}
    catch {console.warn(`[Keeper] 群 ${groupId} 的回复暂未交付，保存回执等待重试`);}
    return {text:null,images:[]};
  }
  isMember(state:KeeperState,userId:number):boolean{return state.players.some(p=>p.userId===userId);}
  canControl(groupId:number,userId:number,role?:string):boolean {
    const state=this.store.active(groupId);
    return !!state&&(state.ownerId===userId||role==='owner'||role==='admin');
  }
  private serial<T>(groupId:number,run:()=>Promise<T>):Promise<T> {
    const prior=this.tails.get(groupId)??Promise.resolve();
    const task=prior.catch(()=>{}).then(run);
    this.tails.set(groupId,task);
    void task.finally(()=>{if(this.tails.get(groupId)===task)this.tails.delete(groupId);}).catch(()=>{});
    return task;
  }
  async prepareModule(moduleId:string):Promise<{pack:ScenarioPack;warnings:string[]}> {
    const sources=loadModuleSources(this.options.db,moduleId);
    const model=this.options.aiConfig.openingModel;
    const sourceKey=createHash('sha256').update(JSON.stringify({schema:1,moduleId,model,reviewModel:this.options.aiConfig.guardrailModel,compiler:COMPILER_PROMPT,reviewer:SCENARIO_REVIEW_PROMPT,sources})).digest('hex');
    const old=this.store.cachedPack(sourceKey);if(old)return validateScenario(old);
    const row=this.options.db.query<{name:string},[string]>('SELECT name FROM scenario_modules WHERE id=?').get(moduleId);
    if(!row)throw new Error('模组不存在');
    let timer:ReturnType<typeof setTimeout>|undefined;
    const controller=new AbortController();
    try {
      const result=await Promise.race([compileScenario(this.options.aiClient,model,row.name,sources,Date.now()+KEEPER_QUALITY.turnMs,{groupId:1,signal:controller.signal}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{const error=new Error('备团超时；没有开始或截断剧本');controller.abort(error);reject(error);},KEEPER_QUALITY.turnMs);})]);
      this.store.putPack(result.pack,result.warnings,sourceKey);return result;
    } finally {if(timer)clearTimeout(timer);controller.abort(new Error('备团请求已结束'));}
  }
  async startSession(groupId:number,_templateId?:string,roomId?:string):Promise<KeeperOutput> {
    if(!roomId)throw new Error('请先选择房间与剧本：.trpg start <房间ID>；首次体验可用 .trpg demo');
    if(this.starts.has(groupId))throw new Error('本群正在备团，请等待结果');
    this.starts.add(groupId);
    try {
      return await this.serial(groupId,async()=>{
        const db=this.options.db;
        if(this.store.active(groupId)||db.query("SELECT id FROM kp_sessions WHERE group_id=? AND status IN ('running','paused')").get(groupId))throw new Error('本群已有进行中或暂停的团');
        const room=db.query<{id:string;group_id:number|null;creator_qq_id:number;module_id:string|null;status:string},[string]>('SELECT id,group_id,creator_qq_id,module_id,status FROM campaign_rooms WHERE id=?').get(roomId);
        if(!room||room.group_id!==groupId||!['reviewing','running'].includes(room.status)||!room.module_id)throw new Error('房间未在本群完成剧本选择和审卡');
        const members=db.query<{qq_id:number;character_id:string|null;ready_at:string|null},[string]>('SELECT qq_id,character_id,ready_at FROM campaign_room_members WHERE room_id=? ORDER BY joined_at,qq_id').all(roomId);
        if(!members.length||members.some(m=>!m.ready_at||!m.character_id))throw new Error('全体成员须选择自己的卡并准备');
        if(members.length>20)throw new Error('单团最多 20 名玩家，请拆分房间');
        const characters=members.map(m=>{
          const character=m.character_id?this.options.store.get(m.character_id):undefined;
          if(!character||character.playerId!==m.qq_id)throw new Error('角色卡不存在或不属于对应玩家');
          snapshotPC(character,'preflight');return structuredClone(character);
        });
        const {pack}=await this.prepareModule(room.module_id);
        const fresh=db.query<{group_id:number;status:string;module_id:string},[string]>('SELECT group_id,status,module_id FROM campaign_rooms WHERE id=?').get(roomId);
        const ready=db.query<{qq_id:number;character_id:string|null;ready_at:string|null},[string]>('SELECT qq_id,character_id,ready_at FROM campaign_room_members WHERE room_id=? ORDER BY joined_at,qq_id').all(roomId);
        if(!fresh||fresh.group_id!==groupId||fresh.module_id!==room.module_id||!['running','reviewing'].includes(fresh.status)||JSON.stringify(ready)!==JSON.stringify(members))throw new Error('备团期间房间/角色/准备状态发生变化，请重新准备');
        if(characters.some(c=>canonical(c)!==canonical(this.options.store.get(c.id))))throw new Error('备团期间角色卡发生变化，请重新审卡准备');
        const state=this.initial(groupId,room.creator_qq_id,roomId,pack,characters.map(c=>snapshotPC(c,pack.entrySceneId)));
        state.imageIds=moduleImageIds(db,room.module_id);
        this.store.create(state);this.options.modeResolver.setGroupMode(groupId,'campaign',state.id);
        return this.emit(groupId,await this.process(state,{id:`${state.id}:opening`,kind:'opening',actorId:state.players[0].userId,text:'开始本次调查；玩家已在房间完成准备。',createdAt:new Date().toISOString()}));
      });
    } finally {this.starts.delete(groupId);}
  }
  async startDemo(groupId:number,userId:number):Promise<KeeperOutput> {
    return this.serial(groupId,async()=>{
      const pack=validateScenario(DEMO_SCENARIO).pack;
      const state=this.initial(groupId,userId,null,pack,[snapshotPC(demoCharacter(userId),pack.entrySceneId)]);
      this.store.create(state);this.options.modeResolver.setGroupMode(groupId,'campaign',state.id);
      return this.emit(groupId,await this.process(state,{id:`${state.id}:opening`,kind:'opening',actorId:userId,text:'开启原创短团体验，当前玩家使用明确标注的预设调查员卡，其他成员可 .trpg join 加入。',createdAt:new Date().toISOString()}));
    });
  }
  private initial(groupId:number,ownerId:number,roomId:string|null,pack:ScenarioPack,players:KeeperState['players']):KeeperState {
    return {schema:1,id:`keeper-${randomUUID()}`,groupId,roomId,ownerId,scenarioId:this.store.putPack(pack),status:'running',version:0,players,facts:[],elapsedMinutes:0,clocks:Object.fromEntries(pack.clocks.map(c=>[c.id,0])),npcNotes:{},openThreads:[],offers:{},sanityExposures:[],beats:[],endingId:null};
  }
  async joinDemo(groupId:number,userId:number):Promise<KeeperOutput> {
    return this.serial(groupId,async()=>{
      const state=this.store.active(groupId);
      if(!state||state.status!=='running'||state.roomId||this.store.pack(state.scenarioId).id!=='rain-radio')return message('只有原创体验团可以在这里加入；正式团请先加入房间并选卡。');
      if(this.isMember(state,userId))return message('你已经在本团中。');
      if(state.players.length>=6)return message('体验团最多六名玩家。');
      const player=snapshotPC(demoCharacter(userId,state.players.length),state.players[0].sceneId);
      this.store.join(state,player);return message(`${player.name} 已加入。直接描述你的行动和台词即可。`);
    });
  }
  pauseSession(groupId:number):string {
    const state=this.store.active(groupId);if(!state||state.status!=='running')return '当前没有进行中的新内核跑团。';
    this.store.changeStatus(state,'paused');this.cancelRun(groupId,'团已暂停');this.options.modeResolver.setGroupMode(groupId,'dice');
    return '跑团已暂停，事实、检定和待交付内容均已保存。用 .trpg resume 继续。';
  }
  async resumeSession(groupId:number):Promise<KeeperOutput> {
    return this.serial(groupId,async()=>{
      let state=this.store.active(groupId);
      if(!state) {
        const old=this.options.db.query<{id:string},[number]>("SELECT id FROM kp_sessions WHERE group_id=? AND status IN ('running','paused')").get(groupId);
        return message(old?'这是旧版团存档，历史仍可在 Web 查看。新内核不猜测迁移隐藏事实；请先结束旧团并重新选择房间。':'没有可继续的团。');
      }
      if(state.status==='paused')state=this.store.changeStatus(state,'running');
      this.store.rebaseAfterStatusChange(state.id);
      this.options.modeResolver.setGroupMode(groupId,'campaign',state.id);
      const undelivered=this.store.undelivered(state.id)[0];if(undelivered)return this.emit(groupId,this.output(undelivered));
      const blocked=this.store.blocked(state.id);
      if(blocked)return message('已恢复。上一回合尚未完成，用 .trpg retry 重试，已有骰子不会重掷。');
      return message(`已恢复《${this.store.pack(state.scenarioId).title}》。${this.statusText(state,undefined)}\n直接继续 RP，或 .trpg recap 回顾。`);
    });
  }
  stopSession(groupId:number):string {
    this.cancelRun(groupId,'团已结束');
    const state=this.store.active(groupId);
    if(state)this.store.changeStatus(state,'ended');
    else {
      const now=new Date().toISOString();
      this.options.db.transaction(()=>{
        this.options.db.run("UPDATE campaign_rooms SET status='ended',updated_at=? WHERE kp_session_id IN (SELECT id FROM kp_sessions WHERE group_id=? AND status IN ('running','paused'))",[now,groupId]);
        this.options.db.run("UPDATE kp_sessions SET status='ended',ended_at=?,updated_at=? WHERE group_id=? AND status IN ('running','paused')",[now,now,groupId]);
      })();
    }
    this.options.modeResolver.setGroupMode(groupId,'dice');return '本团已结束，历史记录保留。';
  }
  endRoomSession(roomId:string):void {
    const groupId=this.store.endRoom(roomId);
    if(groupId){this.cancelRun(groupId,'房间已结束');this.options.modeResolver.setGroupMode(groupId,'dice');}
  }
  async input(groupId:number,userId:number,text:string,kind:InputKind='action',messageId?:string,onThinking?:()=>void):Promise<KeeperOutput> {
    if(kind==='world')return message('世界后续由主持队列产生，不能作为玩家行动提交。');
    const atArrival=this.store.active(groupId);
    if(!atArrival||atArrival.status!=='running')return kind==='action'?{text:null,images:[]}:message('当前没有进行中的团。');
    if(!this.isMember(atArrival,userId))return kind==='action'?{text:null,images:[]}:message('你不是本团玩家。');
    const submitted:KeeperInput={id:messageId?`keeper-input:${atArrival.id}:${messageId}`:`keeper-input:${randomUUID()}`,actorId:userId,kind,text:text.trim(),createdAt:new Date().toISOString()};
    if(!submitted.text||submitted.text.length>8000)return message('行动文字为空或超过 8,000 字符，请分段描述。');
    try {validatePlayerChoice(atArrival,submitted);}catch(error){return message(error instanceof Error?error.message:'选择无效');}
    const accepted=this.store.newTurn(atArrival,submitted,true);
    return this.serial(groupId,async()=>{
      const state=this.store.active(groupId);
      if(!state||state.id!==atArrival.id||state.status!=='running')return message('团已暂停/结束，行动已保留，未裁定。');
      const existing=this.store.turn(accepted.id)!;
      if(existing.status==='rejected')return message(existing.error??'原选择已拒绝，请按当前状态重新选择。');
      if(existing.status==='committed')return this.emit(groupId,this.output(existing));
      const unsent=this.store.undelivered(state.id)[0];
      if(unsent&&this.delivery)await this.emit(groupId,this.output(unsent));
      if(this.store.undelivered(state.id).length)return message('你的行动已保存排队。上一条回复尚未交付，请 .trpg retry 恢复。');
      if(this.store.blocked(state.id))return message('你的行动已保存排队。上一回合尚未完成，请由原行动玩家或房主 .trpg retry。');
      onThinking?.();
      return this.drain(groupId,state.id);
    });
  }
  private async drain(groupId:number,sessionId:string):Promise<KeeperOutput> {
    let output:KeeperOutput={text:null,images:[]};
    let worldSteps=0;
    while(true) {
      const queued=this.store.queued(sessionId)[0];if(!queued)break;
      if(queued.input.kind==='world'&&worldSteps++>=8)return message('本批世界后续已保存，可 .trpg retry 继续结算。');
      const state=this.store.active(groupId);
      if(!state||state.id!==sessionId||state.status!=='running'||this.store.blocked(sessionId)||this.store.undelivered(sessionId).length)break;
      this.store.activate(queued,state);
      output=await this.process(state,queued.input);
      if(!this.delivery)return output;
      await this.emit(groupId,output);output={text:null,images:[]};
    }
    return output;
  }
  async retry(groupId:number,userId:number,role?:string):Promise<KeeperOutput> {
    return this.serial(groupId,async()=>{
      const state=this.store.active(groupId);if(!state||!this.isMember(state,userId)&&!this.canControl(groupId,userId,role))return message('没有可重试的团，或你无权操作。');
      const unsent=this.store.undelivered(state.id)[0];
      if(unsent) {
        const output=await this.emit(groupId,this.output(unsent));
        if(!this.delivery||this.store.undelivered(state.id).length)return output;
      }
      if(state.status!=='running')return message('请先 .trpg resume。');
      const blocked=this.store.blocked(state.id);
      if(!blocked)return this.store.queued(state.id).length?this.drain(groupId,state.id):message('没有待重试的回合。');
      if(blocked.input.actorId!==userId&&!this.canControl(groupId,userId,role))return message('请由原行动玩家或房主重试。');
      const output=await this.emit(groupId,await this.process(state,blocked.input));
      if(!this.delivery||this.store.blocked(state.id)||this.store.undelivered(state.id).length)return output;
      return this.drain(groupId,state.id);
    });
  }
  private async process(state:KeeperState,input:KeeperInput):Promise<KeeperOutput> {
    const turn=this.store.newTurn(state,input);
    if(turn.status==='committed')return this.output(turn);
    if(input.kind==='world'&&(input.origin!=='host'||!needsWorldTurn(state))){this.store.rejectChoice(turn.id,'当前已不需要宿主NPC处置。');return {text:null,images:[]};}
    if(!this.store.receipts(turn.id).length) {
      const pc=state.players.find(p=>p.userId===input.actorId),blocked=pc?.conditions.find(c=>['死亡','昏迷','濒死','永久疯狂','疯狂昏厥'].includes(c));
      if(input.kind==='action'&&blocked){const text=`${pc!.name}目前处于${blocked}，无法执行新行动；可以用 .trpg recap 查看自己的已知记录。`;this.store.rejectChoice(turn.id,text);return message(text);}
      try {validatePlayerChoice(state,input);}catch(error){
        const text=error instanceof Error?error.message:'选择无效';this.store.rejectChoice(turn.id,text);return message(text);
      }
    }
    if(turn.baseVersion!==state.version)return message('待定回合与当前世界版本不一致，未重掷或改写记录。');
    const controller=new AbortController(),run:{controller:AbortController;waiting?:WaitingLease}={controller};
    this.activeRuns.set(state.groupId,run);
    try{run.waiting=this.waiting?.start(state,this.store.pack(state.scenarioId),turn);}catch(error){console.warn('[Keeper] 可选等待旁白未启动',error);}
    try {
      const result=await this.harness.run(state,this.store.pack(state.scenarioId),turn,controller.signal);
      await run.waiting?.finish();controller.signal.throwIfAborted();
      this.store.commit(turn,result.state,result.draft,result.audit);
      if(result.state.status==='ended')this.options.modeResolver.setGroupMode(state.groupId,'dice');
      return this.output(this.store.turn(turn.id)!);
    } catch(error) {
      const detail=error instanceof Error?error.message:'未知错误';
      this.store.fail(turn.id,detail);console.warn(`[Keeper] 回合 ${turn.id} 未提交：${detail}`);
      if(controller.signal.aborted&&this.store.state(state.id)?.status!=='running')return {text:null,images:[]};
      return message('这一回合没有完成裁定，世界进度未改变，已有骰子已保留。可 .trpg retry 重试，或先 .trpg pause。');
    } finally {
      await run.waiting?.finish();
      if(this.activeRuns.get(state.groupId)===run)this.activeRuns.delete(state.groupId);
    }
  }
  output(turn:KeeperTurn):KeeperOutput {
    if(!turn.output)return message('回合尚未完成。');
    const all=this.store.deliveryKeys(turn.output);
    if(all.every(k=>turn.delivered.includes(k)))return {text:null,images:[]};
    return {text:turn.output.publicText||null,plainText:true,images:turn.output.images??[],privateMessages:turn.output.privateTexts,delivery:{turnId:turn.id,acknowledge:part=>this.store.acknowledge(turn.id,part),delivered:turn.delivered,verifyImage:image=>verifyHandout(this.store.state(turn.sessionId)!,image)}};
  }
  status(groupId:number,userId?:number):string {
    const state=this.store.active(groupId);return state?this.statusText(state,userId):'当前没有新内核跑团。';
  }
  playerView(sessionId:string,userId:number):KeeperPlayerView|null {
    const state=this.store.state(sessionId);
    if(!state||!this.isMember(state,userId))return null;
    const view=visibleView(state,this.store.pack(state.scenarioId),userId);
    const pc=state.players.find(p=>p.userId===userId)!;const offer=state.offers[String(userId)];
    const privateMessages=this.store.history(sessionId,userId,40).filter(m=>m.role==='assistant').flatMap((m,i)=>{
      const parsed=JSON.parse(m.content) as {privateTexts?:Array<{userId:number;text:string}>};
      return (parsed.privateTexts??[]).map(p=>({id:`${sessionId}:private:${i}`,text:p.text}));
    });
    return {engine:'keeper-v1',sessionId,title:view.title,status:state.status,version:state.version,elapsedMinutes:state.elapsedMinutes,players:view.players.map(p=>({userId:p.userId,name:p.name,location:p.location})),knownFacts:view.facts,investigator:{name:pc.name,hp:pc.hp,hpMax:pc.hpMax,san:pc.san,luck:pc.luck,mp:pc.mp,conditions:pc.conditions,inventory:pc.inventory},pendingChoice:offer?{skill:offer.skill,roll:offer.roll,target:offer.target,difficulty:offer.difficulty,failure:offer.failure,pushFailure:offer.pushFailure}:null,pendingTurn:!!this.store.blocked(sessionId),pendingDelivery:this.store.undelivered(sessionId).length>0,privateMessages};
  }
  private statusText(state:KeeperState,userId?:number):string {
    const view=visibleView(state,this.store.pack(state.scenarioId),userId);
    const offer=userId?state.offers[String(userId)]:undefined;
    return `《${view.title}》 · ${state.status} · 已过 ${state.elapsedMinutes} 分钟\n${view.players.map(p=>`${p.name}：${p.location}`).join('\n')}${offer?`\n你有一项待定失败：${offer.skill}。可接受、孤注一掷或使用幸运。`:''}`;
  }
}
