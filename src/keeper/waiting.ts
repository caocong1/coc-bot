import {createHash} from 'crypto';
import {readFileSync} from 'fs';
import type {KeeperState,KeeperTurn,ScenarioPack} from './types';
import type {KeeperStore} from './store';
import {visibleView,validateDraft} from './reducer';
import {keeperChat,type KeeperModelClient} from './model';
import {exact,json,list,oneOf,str} from './validation';
import {KEEPER_QUALITY} from './policy';
import {WaitingStore,type WaitingAudience,type WaitingNotice} from './WaitingStore';

export interface WaitingEvidence {id:string;text:string;kind:'scene'|'known-fact'}
export interface WaitingContext {
  audience:WaitingAudience;evidence:WaitingEvidence[];gameMinute:number;
  pendingDeclaration:{kind:string;authority:'unresolved declaration, not an outcome'};
  previous:string[];
}
export interface WaitingTransport {
  send(notice:WaitingNotice):Promise<number>;
  retract(notice:WaitingNotice):Promise<void>;
}
export interface WaitingClock {now():number;set(callback:()=>void,ms:number):unknown;clear(timer:unknown):void}
const clock:WaitingClock={now:()=>Date.now(),set:(f,ms)=>{const t=setTimeout(f,ms);t.unref?.();return t;},clear:t=>clearTimeout(t as ReturnType<typeof setTimeout>)};
export interface WaitingOptions {model?:string;intervalMs?:number;callMs?:number;clock?:WaitingClock}
export interface WaitingLease {finish():Promise<void>}
const prompt=(name:string)=>readFileSync(new URL(`./prompts/${name}.md`,import.meta.url),'utf8');
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Only existing reader projections enter the optional model. Never pass pack truth, queues or pending results. */
export function waitingProjection(state:KeeperState,pack:ScenarioPack,turn:KeeperTurn,previous:string[]):{context:WaitingContext;sources:Record<string,string>} {
  const sameScene=new Set(state.players.map(p=>p.sceneId)).size===1;
  const sameChasePlace=!state.chase||new Set(state.chase.participants.filter(p=>p.id.startsWith('pc:')).map(p=>p.position)).size<=1;
  const audience:WaitingAudience=sameScene&&sameChasePlace?'all':turn.input.actorId;
  const view=visibleView(state,pack,audience==='all'?undefined:audience),evidence:WaitingEvidence[]=[],sources:Record<string,string>={};
  const add=(source:string,text:string,kind:WaitingEvidence['kind'])=>{const id=`e${evidence.length+1}`;evidence.push({id,text,kind});sources[id]=source;};
  for(const scene of view.scenes)add(`scene:${scene.id}`,`${scene.name}：${scene.description}`,'scene');
  for(const fact of view.facts.slice(-12))add(`fact:${fact.id}`,fact.text,'known-fact');
  // Delivered rule text and unresolved player prose are not sensory authority for this role.
  return {context:{audience,evidence,gameMinute:state.elapsedMinutes,pendingDeclaration:{kind:turn.input.kind,authority:'unresolved declaration, not an outcome'},previous},sources};
}
export function waitingContext(_store:KeeperStore,state:KeeperState,pack:ScenarioPack,turn:KeeperTurn,previous:string[]):WaitingContext {
  return waitingProjection(state,pack,turn,previous).context;
}

export function parseWaitingCandidate(raw:string,context:WaitingContext,state:KeeperState):{decision:'emit'|'hold';text:string;refs:string[]} {
  const value=exact(json(raw),['decision','text','refs'],'waiting candidate');
  const decision=oneOf(value.decision,['emit','hold']),refs=list(value.refs,'waiting refs',6).map(r=>str(r,'waiting ref',160));
  if(typeof value.text!=='string')throw Error('等待旁白正文无效');const text=value.text.trim();
  if(decision==='hold'){if(text||refs.length)throw Error('不发言时不得夹带正文');return {decision,text,refs};}
  if(!text||text.length>180||!refs.length||new Set(refs).size!==refs.length)throw Error('等待旁白须为1..180字符，引用1..6个不重复的给定编号');
  const unknown=refs.filter(id=>!context.evidence.some(e=>e.id===id));
  if(unknown.length)throw Error(`无效引用 ${JSON.stringify(unknown)}；可用编号只有 ${context.evidence.map(e=>e.id).join(', ')}，须按内容重新选择，不猜原始记录ID`);
  validateDraft({publicText:text,privateTexts:[]},state);return {decision,text,refs};
}

/** Independent, disposable presentation. Its source of authority is already visible material, never its own prose. */
export class KeeperWaitingNarrator {
  readonly records:WaitingStore;
  private active=new Set<WaitingLease>();
  constructor(private store:KeeperStore,private ai:KeeperModelClient,private transport:WaitingTransport,private options:WaitingOptions={}){
    this.records=new WaitingStore(store);
    if(!Number.isSafeInteger(options.intervalMs??KEEPER_QUALITY.waitingIntervalMs)||(options.intervalMs??KEEPER_QUALITY.waitingIntervalMs)<1)throw Error('等待旁白间隔无效');
  }
  async recover():Promise<void>{
    // Never resend an uncertain old network operation. Only retract confirmed receipts owned by this outbox.
    for(const notice of this.records.unfinished()){
      if(notice.messageId)await this.retract(notice);
      else this.records.update(notice.id,notice.status==='sending'?'uncertain':'cancelled');
    }
  }
  async close():Promise<void>{await Promise.all([...this.active].map(l=>l.finish()));}
  private async retract(notice:WaitingNotice):Promise<void>{
    try{await this.transport.retract(notice);this.records.update(notice.id,'retracted');}
    catch{this.records.update(notice.id,'retraction-failed');}
  }
  start(state:KeeperState,pack:ScenarioPack,turn:KeeperTurn):WaitingLease {
    const time=this.options.clock??clock,interval=this.options.intervalMs??KEEPER_QUALITY.waitingIntervalMs,started=time.now();
    const controller=new AbortController();let stopped=false,timer:unknown,delivery:Promise<void>|undefined,finished:Promise<void>|undefined;
    const noticeIds:string[]=[],sent=new Set<string>();
    const live=()=>!stopped&&!controller.signal.aborted&&this.records.current(turn);
    const call=async(system:string,payload:unknown,phase:'waiting-draft'|'waiting-review')=>{
      const limit=new AbortController(),abort=()=>limit.abort(controller.signal.reason);controller.signal.addEventListener('abort',abort,{once:true});
      let rejectAbort!:()=>void;const cancelled=new Promise<never>((_,reject)=>{rejectAbort=()=>reject(limit.signal.reason);limit.signal.addEventListener('abort',rejectAbort,{once:true});});
      const timeout=setTimeout(()=>limit.abort(Error('可选等待旁白超时')),this.options.callMs??KEEPER_QUALITY.waitingCallMs);timeout.unref?.();
      try{controller.signal.throwIfAborted();return await Promise.race([keeperChat(this.ai,this.options.model??KEEPER_QUALITY.waitingModel,phase==='waiting-review'?'kp.guardrail':'kp.chat',[{role:'system',content:system},{role:'user',content:JSON.stringify(payload)}],{groupId:state.groupId,sessionId:state.id,turnId:turn.id,phase,effort:phase==='waiting-review'?'high':'low',signal:limit.signal}),cancelled]);}
      finally{clearTimeout(timeout);controller.signal.removeEventListener('abort',abort);limit.signal.removeEventListener('abort',rejectAbort);limit.abort(Error('等待旁白调用已结束'));}
    };
    const tick=async()=>{
      let notice:WaitingNotice|null=null,audit:Record<string,unknown>={};
      const scope={groupId:state.groupId,sessionId:state.id,turnId:turn.id},attemptStart=this.ai.keeperAttempts?.(scope).length??0;
      const save=(status:WaitingNotice['status'],text?:string)=>{
        audit.modelAttempts=this.ai.keeperAttempts?.(scope).slice(attemptStart)??[];
        if(notice)this.records.update(notice.id,status,{audit,...(text===undefined?{}:{text})});
      };
      try{
        if(!live())return;
        const projection=waitingProjection(state,pack,turn,this.records.previous(turn.id)),context=projection.context;
        if(!context.evidence.length)return;
        const draftPrompt=prompt('waiting'),reviewPrompt=prompt('waiting-reviewer');
        const candidates:Array<{draft:string;review?:string;issues?:string[]}>=[];
        audit={context,contextHash:hash(context),sources:projection.sources,candidates,promptHashes:{draft:hash(draftPrompt),review:hash(reviewPrompt)},model:this.options.model??KEEPER_QUALITY.waitingModel,waitedMs:time.now()-started};
        notice=this.records.begin(turn,state.groupId,context.audience,audit);if(!notice)return;noticeIds.push(notice.id);
        let candidate:ReturnType<typeof parseWaitingCandidate>|undefined,revision:{candidate:string;issues:string[]}|undefined;
        for(let attempt=0;attempt<KEEPER_QUALITY.waitingCandidates;attempt++){
          const raw=await call(draftPrompt,{...context,...(revision?{revision}:{})},'waiting-draft'),row:{draft:string;review?:string;issues?:string[]}={draft:raw.slice(0,12000)};
          candidates.push(row);audit.draft=row.draft;if(!live()){save('cancelled');return;}
          let parsed:ReturnType<typeof parseWaitingCandidate>;
          try{parsed=parseWaitingCandidate(raw,context,state);}catch(error){row.issues=[error instanceof Error?error.message:'候选格式无效'];revision={candidate:row.draft,issues:row.issues};save('generating');continue;}
          if(parsed.decision==='hold'){save('held');return;}
          const rawReview=await call(reviewPrompt,{...context,candidate:parsed},'waiting-review');row.review=rawReview.slice(0,12000);audit.review=row.review;
          if(!live()){save('cancelled');return;}
          try{
            const review=exact(json(rawReview),['approved','issues'],'waiting review');
            if(typeof review.approved!=='boolean')throw Error('等待旁白复核没有明确结论');
            row.issues=list(review.issues,'waiting issues',12).map(v=>str(v,'waiting issue',1000));
            if(context.previous.includes(parsed.text)){save('held');return;}
            if(review.approved&&!row.issues.length){candidate=parsed;break;}
            if(!row.issues.length)row.issues=['独立复核未批准'];
          }catch(error){row.issues=[error instanceof Error?error.message:'复核格式无效'];}
          revision={candidate:row.draft,issues:row.issues};save('generating');
        }
        if(!candidate){save('rejected');return;}
        audit.approvedRefs=candidate.refs.map(id=>({id,source:projection.sources[id]}));
        save('ready',candidate.text);
        if(!live()||!this.records.claim(notice.id,turn)){this.records.update(notice.id,'cancelled');return;}
        const ready=this.records.get(notice.id)!;
        delivery=(async()=>{
          try{
            if(!live()){this.records.update(ready.id,'cancelled');return;}
            const messageId=await this.transport.send(ready);
            if(!Number.isSafeInteger(messageId)||messageId<=0)throw Error('没有可确认的等待消息回执');
            this.records.update(ready.id,'sent',{messageId:String(messageId)});sent.add(ready.id);
            if(!live()){await this.retract(this.records.get(ready.id)!);sent.delete(ready.id);}
          }catch(error){audit.deliveryError=error instanceof Error?error.message:'等待投递未确认';save('uncertain');}
        })();
        await delivery;
      }catch(error){audit.error=error instanceof Error?error.message:'等待旁白失败';save(stopped?'cancelled':'rejected');}
      finally{
        if(live()){
          const due=started+(Math.floor((time.now()-started)/interval)+1)*interval;
          timer=time.set(()=>{void tick().catch(error=>console.warn('[Keeper] 可选等待旁白失败',error));},Math.max(1,due-time.now()));
        }
      }
    };
    const lease:WaitingLease={finish:()=>finished??=(async()=>{
      stopped=true;if(timer!==undefined)time.clear(timer);controller.abort(Error('正式回合已停止等待'));
      // Do not await an uncooperative model; only fence an already-started transport operation.
      try{
        await delivery;
        for(const id of noticeIds){const row=this.records.get(id);if(row&&['generating','ready'].includes(row.status))this.records.update(id,'cancelled');}
        for(const id of sent){const row=this.records.get(id);if(row?.status==='sent')await this.retract(row);}
      }catch(error){console.warn('[Keeper] 可选等待旁白清理失败',error);}
      finally{this.active.delete(lease);}
    })()};
    this.active.add(lease);timer=time.set(()=>{void tick().catch(error=>console.warn('[Keeper] 可选等待旁白失败',error));},interval);return lease;
  }
}
