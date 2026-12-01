import {expect,test} from 'bun:test';
import {fixture,input,proposal,ScriptAI} from './fixtures';
import {KeeperWaitingNarrator,parseWaitingCandidate,waitingContext,waitingProjection,type WaitingClock,type WaitingTransport} from '../../src/keeper/waiting';
import {WaitingStore,type WaitingNotice} from '../../src/keeper/WaitingStore';
import {KeeperRuntime} from '../../src/keeper/runtime';
import {CharacterStore} from '../../src/commands/sheet/CharacterStore';
import {ModeResolver} from '../../src/runtime/ModeResolver';
import {createKeeperWaitingTransport} from '../../src/runtime/CampaignOutputDelivery';
import {isWorkerModelAllowed} from '../../src/chat/harness/LocalWorkerBroker';
import type {KeeperModelClient} from '../../src/keeper/model';

class TestClock implements WaitingClock {
  t=0;next=0;tasks=new Map<number,{at:number;fn:()=>void}>();
  now(){return this.t;}
  set(fn:()=>void,ms:number){const id=++this.next;this.tasks.set(id,{at:this.t+ms,fn});return id;}
  clear(id:unknown){this.tasks.delete(id as number);}
  advance(ms:number){this.t+=ms;for(const[id,task]of [...this.tasks])if(task.at<=this.t){this.tasks.delete(id);task.fn();}}
}
async function until(check:()=>boolean){for(let i=0;i<100&&!check();i++)await Bun.sleep(1);expect(check()).toBe(true);}
const approved={approved:true,issues:[]};
const candidate=(text='门厅里，灯光映着桌面。')=>({decision:'emit',text,refs:['e2']});
function setup(split=false){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.truths[0].text+=' GM-ONLY-CANARY';f.pack.npcs[0].motive+=' NPC-SECRET-CANARY';f.pack.scenes[0].keeperNotes+=' SCENE-SECRET-CANARY';
  if(split)f.state.players[1].sceneId='archive';f.state.scenarioId=f.store.putPack(f.pack);
  f.state.facts=[{id:'light',text:'门厅的灯光照着桌面。',audience:'all',refs:[],kind:'observation'},{id:'mine',text:'OWN-PRIVATE-CANARY',audience:[101],refs:[],kind:'observation'},{id:'other',text:'OTHER-PRIVATE-CANARY',audience:[102],refs:[],kind:'observation'}];
  f.store.create(f.state);const turn=f.store.newTurn(f.state,input('waiting','我问守夜员信是谁送来的。'));
  const clock=new TestClock(),sent:WaitingNotice[]=[],retracted:WaitingNotice[]=[];
  const transport:WaitingTransport={send:async notice=>{sent.push(notice);return 1000+sent.length;},retract:async notice=>{retracted.push(notice);}};
  const ai=new ScriptAI((s,p)=>{expect(JSON.stringify(p)).not.toMatch(/GM-ONLY-CANARY|NPC-SECRET-CANARY|SCENE-SECRET-CANARY|OTHER-PRIVATE-CANARY/);return s.startsWith('你负责CoC等待')?candidate():approved;});
  return {...f,turn,clock,sent,retracted,transport,ai};
}

test('waiting: minute cadence, independent review and confirmed retraction leave the game, history and events unchanged',async()=>{
  const f=setup(),waiter=new KeeperWaitingNarrator(f.store,f.ai,f.transport,{clock:f.clock}),before=JSON.stringify(f.store.state(f.state.id)),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(59_999);await Bun.sleep(1);expect(f.ai.calls).toHaveLength(0);f.clock.advance(1);await until(()=>f.sent.length===1);expect(f.ai.calls).toHaveLength(2);expect(f.sent[0].audience).toBe('all');expect(JSON.stringify(f.ai.calls)).not.toContain('OWN-PRIVATE-CANARY');expect(f.store.history(f.state.id)).toEqual([]);expect(JSON.stringify(f.store.state(f.state.id))).toBe(before);expect(f.db.query('SELECT count(*) n FROM keeper_events').get()).toEqual({n:1});
    f.clock.advance(60_000);await until(()=>f.ai.calls.length===4);await until(()=>waiter.records.get(f.sent[0].id)?.status==='sent');expect(f.ai.calls[2].payload.previous).toContain(candidate().text);expect(f.sent).toHaveLength(1); // Exact repeat is not resent even if a model reviewer overlooks it.
    await lease.finish();expect(f.retracted).toHaveLength(1);expect(waiter.records.get(f.sent[0].id)?.status).toBe('retracted');f.clock.advance(180_000);await Bun.sleep(1);expect(f.ai.calls).toHaveLength(4);expect(JSON.stringify(f.store.state(f.state.id))).toBe(before);
  }finally{await lease.finish();f.db.close();}
});

test('waiting: split projection includes only the actor private line and never posts it to the group',async()=>{
  const f=setup(true),waiter=new KeeperWaitingNarrator(f.store,f.ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(60_000);await until(()=>f.sent.length===1);expect(f.sent[0].audience).toBe(101);expect(JSON.stringify(f.ai.calls)).toContain('OWN-PRIVATE-CANARY');expect(JSON.stringify(f.ai.calls)).not.toContain('OTHER-PRIVATE-CANARY');expect(Object.values(waitingProjection(f.state,f.pack,f.turn,[]).sources)).not.toContain('scene:archive');}
  finally{await lease.finish();f.db.close();}
});

test('waiting: delivered rule/OOC text and unresolved player prose never enter the optional sensory context',()=>{
  const f=setup();try{f.db.run('DELETE FROM keeper_turns WHERE id=?',[f.turn.id]);const prior=f.store.newTurn(f.state,input('prior-rule'));
    f.store.commit(prior,structuredClone(f.state),{publicText:'REMOTE-MECHANICAL-DEATH，远处角色HP归零并死亡。',privateTexts:[]},{});const state=f.store.state(f.state.id)!,turn=f.store.newTurn(state,input('new-waiting','UNRESOLVED-SECRET-CANARY')),context=waitingContext(f.store,state,f.pack,turn,[]);
    expect(JSON.stringify(context)).not.toContain('REMOTE-MECHANICAL-DEATH');expect(JSON.stringify(context)).not.toContain('UNRESOLVED-SECRET-CANARY');expect(()=>parseWaitingCandidate(JSON.stringify({...candidate(),refs:['public:0']}),context,state)).toThrow();
  }finally{f.db.close();}
});

test('waiting: real waiting never advances darkness, injuries or a pending NPC response, and a semantic rejection is not delivered',async()=>{
  const f=setup(),ai=new ScriptAI(s=>s.startsWith('你负责CoC等待')?candidate('夜色越来越深，守夜员终于点头。'):{approved:false,issues:['真实等待未推进时间，也未批准NPC回答']}),waiter=new KeeperWaitingNarrator(f.store,ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(600_000);await until(()=>ai.calls.length===4);await Bun.sleep(1);expect(f.sent).toHaveLength(0);expect(f.store.state(f.state.id)?.elapsedMinutes).toBe(0);expect(f.store.state(f.state.id)?.facts).toEqual(f.state.facts);expect(f.db.query("SELECT status FROM keeper_wait_notices").get()).toEqual({status:'rejected'});}
  finally{await lease.finish();f.db.close();}
});

test('waiting: invalid references, execution fields, transport markers and malformed reviews cannot become a notice',async()=>{
  const f=setup(),context=waitingContext(f.store,f.state,f.pack,f.turn,[]);
  try{for(const value of [{...candidate(),refs:['hidden-rule']},{...candidate(),operations:[{type:'time',minutes:1}]},candidate('[CQ:image,file=secret]'),{decision:'hold',text:'偷偷夹带回答',refs:[]}])expect(()=>parseWaitingCandidate(JSON.stringify(value),context,f.state)).toThrow();
    const ai=new ScriptAI(s=>s.startsWith('你负责CoC等待')?candidate():{approved:true}),waiter=new KeeperWaitingNarrator(f.store,ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);f.clock.advance(60_000);await until(()=>ai.calls.length===4);await Bun.sleep(1);expect(f.sent).toHaveLength(0);await lease.finish();
  }finally{f.db.close();}
});

test('waiting: opaque IDs are never shown, a wrong reference must be rewritten then independently reviewed',async()=>{
  const f=setup();let drafts=0;
  const ai=new ScriptAI((system,payload)=>{
    expect(JSON.stringify(payload)).not.toContain('fact:light');
    if(!system.startsWith('你负责CoC等待')){expect(payload.candidate.refs).toEqual(['e2']);return approved;}
    if(++drafts===1)return{...candidate(),refs:['fact:invented-long-turn-30:fact:1']};
    expect(payload.revision.issues.join(' ')).toContain('e2');return candidate();
  }),waiter=new KeeperWaitingNarrator(f.store,ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(60_000);await until(()=>f.sent.length===1);expect(ai.calls).toHaveLength(3);const audit=f.sent[0].audit as any;expect(audit.sources.e2).toBe('fact:light');expect(audit.approvedRefs).toEqual([{id:'e2',source:'fact:light'}]);expect(audit.candidates).toHaveLength(2);expect(audit.candidates[0].issues[0]).toContain('无效引用');expect(audit.candidates[1].review).toBe(JSON.stringify(approved));expect(f.store.state(f.state.id)?.version).toBe(0);}
  finally{await lease.finish();f.db.close();}
});

test('waiting: independent semantic review uses the dedicated guardrail transport and high effort',async()=>{
  const f=setup(),scopes:Array<{feature:string;effort?:string}>=[];
  const ai=Object.assign(f.ai,{keeperChat:(...args:Parameters<NonNullable<KeeperModelClient['keeperChat']>>)=>{scopes.push({feature:args[0],effort:args[2]?.effort});return f.ai.chat('isolated',args[1]);}}),waiter=new KeeperWaitingNarrator(f.store,ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(60_000);await until(()=>f.sent.length===1);expect(scopes).toEqual([{feature:'kp.chat',effort:'low'},{feature:'kp.guardrail',effort:'high'}]);}finally{await lease.finish();f.db.close();}
});

test('waiting: a semantic revision is checked again and never sends the first rejected candidate',async()=>{
  const f=setup();let drafts=0;
  const ai=new ScriptAI((system,payload)=>system.startsWith('你负责CoC等待')?candidate(++drafts===1?'守夜员终于点头，保证你们安全。':'门厅里，灯光映着桌面。'):payload.candidate.text.includes('终于')?{approved:false,issues:['没有依据的新NPC动作和安全承诺']}:approved),waiter=new KeeperWaitingNarrator(f.store,ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(60_000);await until(()=>f.sent.length===1);expect(ai.calls).toHaveLength(4);expect(f.sent[0].text).toBe(candidate().text);expect(ai.calls[2].payload.revision.issues).toEqual(['没有依据的新NPC动作和安全承诺']);expect(f.store.state(f.state.id)?.elapsedMinutes).toBe(0);}
  finally{await lease.finish();f.db.close();}
});

test('waiting: persistent invalid references exhaust only the bounded candidate budget without any send',async()=>{
  const f=setup(),ai=new ScriptAI(()=>({...candidate(),refs:['e404']})),waiter=new KeeperWaitingNarrator(f.store,ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(60_000);await until(()=>waiter.records.unfinished().length===0&&ai.calls.length===2);expect(f.sent).toHaveLength(0);expect(f.db.query('SELECT status FROM keeper_wait_notices').get()).toEqual({status:'rejected'});expect(f.store.state(f.state.id)?.version).toBe(0);}
  finally{await lease.finish();f.db.close();}
});

test('waiting: one in-flight generation never piles up and a late model answer is discarded after completion',async()=>{
  const f=setup();let release!:(v:unknown)=>void;const gate=new Promise(resolve=>{release=resolve;}),ai=new ScriptAI(()=>gate),waiter=new KeeperWaitingNarrator(f.store,ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(60_000);await until(()=>ai.calls.length===1);f.clock.advance(180_000);expect(ai.calls).toHaveLength(1);await lease.finish();release(candidate());await Bun.sleep(2);expect(f.sent).toHaveLength(0);expect(f.clock.tasks.size).toBe(0);expect(f.db.query('SELECT status FROM keeper_wait_notices').get()).toEqual({status:'cancelled'});}
  finally{release(candidate());await lease.finish();f.db.close();}
});

test('waiting: a world version change while review is outstanding invalidates the text before transport',async()=>{
  const f=setup();let release!:(v:unknown)=>void;const gate=new Promise(resolve=>{release=resolve;}),ai=new ScriptAI(s=>s.startsWith('你负责CoC等待')?candidate():gate),waiter=new KeeperWaitingNarrator(f.store,ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(60_000);await until(()=>ai.calls.length===2);f.store.changeStatus(f.state,'paused');release(approved);await Bun.sleep(2);expect(f.sent).toHaveLength(0);expect(f.db.query('SELECT status FROM keeper_wait_notices').get()).toEqual({status:'cancelled'});}
  finally{release(approved);await lease.finish();f.db.close();}
});

test('waiting: uncertain network results are not resent, while restart retracts only confirmed own messages',async()=>{
  const f=setup(),transport:WaitingTransport={send:async()=>{throw Error('unknown delivery');},retract:f.transport.retract},waiter=new KeeperWaitingNarrator(f.store,f.ai,transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn);
  try{f.clock.advance(60_000);await until(()=>f.ai.calls.length===2);await until(()=>f.db.query<{status:string},[]>('SELECT status FROM keeper_wait_notices').get()?.status==='uncertain');await lease.finish();await waiter.recover();expect(f.retracted).toHaveLength(0);
    const records=new WaitingStore(f.store),confirmed=records.begin(f.turn,f.state.groupId,'all',{})!,unknown=records.begin(f.turn,f.state.groupId,'all',{})!;records.update(confirmed.id,'sent',{messageId:'42'});records.update(unknown.id,'sending');await waiter.recover();expect(f.retracted.map(x=>x.messageId)).toEqual(['42']);expect(records.get(confirmed.id)?.status).toBe('retracted');expect(records.get(unknown.id)?.status).toBe('uncertain');
  }finally{await lease.finish();f.db.close();}
});

test('waiting: presentation cleanup storage failure cannot reject completion or leave a live timer',async()=>{
  const f=setup(),waiter=new KeeperWaitingNarrator(f.store,f.ai,f.transport,{clock:f.clock}),lease=waiter.start(f.state,f.pack,f.turn),get=waiter.records.get.bind(waiter.records);
  try{
    f.clock.advance(60_000);await until(()=>f.sent.length===1);await until(()=>waiter.records.get(f.sent[0].id)?.status==='sent');
    waiter.records.get=()=>{throw Error('presentation storage unavailable');};
    await expect(lease.finish()).resolves.toBeUndefined();await expect(waiter.close()).resolves.toBeUndefined();
    f.clock.advance(300_000);await Bun.sleep(1);expect(f.clock.tasks.size).toBe(0);expect(f.ai.calls).toHaveLength(2);expect(f.store.state(f.state.id)?.version).toBe(0);
  }finally{waiter.records.get=get;await lease.finish();f.db.close();}
});

test('waiting transport: plain group text is not observed as chat memory, private failure has no group fallback, and retraction needs a valid receipt',async()=>{
  const f=setup(),calls:unknown[][]=[],deleted:number[]=[];
  const transport=createKeeperWaitingTransport({sendGroupMessage:async(...args)=>{calls.push(args);return 55;},sendPrivateMessage:async()=>{throw Error('not friends');},deleteMsg:async id=>{deleted.push(id);}}),records=new WaitingStore(f.store),notice=records.begin(f.turn,f.state.groupId,'all',{})!;
  try{notice.text='门厅里，灯光映着桌面。';expect(await transport.send(notice)).toBe(55);expect(calls[0]).toEqual([f.state.groupId,[{type:'text',data:{text:notice.text}}],[]]);await expect(transport.send({...notice,audience:101})).rejects.toThrow('not friends');expect(calls).toHaveLength(1);for(const id of ['bad','-1','9e3','99999999999999999999'])await expect(transport.retract({...notice,messageId:id})).rejects.toThrow();await transport.retract({...notice,messageId:'55'});expect(deleted).toEqual([55]);}
  finally{f.db.close();}
});

test('waiting model permission: the configured optional model is limited to its declared engine and tool-less role',()=>{
  expect(isWorkerModelAllowed({model:'swe-2'},'swe-2',{})).toBe(true);
  expect(isWorkerModelAllowed({model:'swe-2-flash',role:'review'},'swe-2',{})).toBe(true);
  for(const role of ['task','chat','judge'] as const)expect(isWorkerModelAllowed({model:'swe-2-flash',role},'swe-2',{})).toBe(false);
  expect(isWorkerModelAllowed({model:'unapproved',role:'review'},'swe-2',{})).toBe(false);
  expect(isWorkerModelAllowed({model:'swe-2-flash',engine:'codex',role:'review'},'gpt-6.1-sol',{})).toBe(false);
  expect(isWorkerModelAllowed({model:'swe-2-flash',role:'review'},'swe-2',{KEEPER_WAIT_ENABLED:'0'})).toBe(false);
  expect(isWorkerModelAllowed({model:'gpt-6.1-terra',engine:'codex',role:'review'},'gpt-6.1-sol',{KEEPER_WAIT_ENGINE:'codex',KEEPER_WAIT_MODEL:'gpt-6.1-terra'})).toBe(true);
});

function runtime(f:ReturnType<typeof setup>,main:ScriptAI){return new KeeperRuntime({db:f.db,aiClient:main,aiConfig:{chatModel:'main',openingModel:'main',guardrailModel:'review',recapModel:'main',imagePromptModel:'unused'},store:new CharacterStore(f.db),modeResolver:new ModeResolver(),harness:{protocol:'transaction'}});}
const mainPlan=()=>({preparations:[],rule:null,branches:{default:{proposal:proposal(),draft:{publicText:'守夜员仍站在柜台后。',privateTexts:[]}}}});

test('waiting runtime: model work is independent, pause aborts the main request and retracts presentation without a late commit',async()=>{
  const f=setup();f.db.run('DELETE FROM keeper_turns WHERE id=?',[f.turn.id]);let release!:(v:unknown)=>void;const gate=new Promise(resolve=>{release=resolve;}),main=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:gate),rt=runtime(f,main);rt.setWaitingPresentation(f.ai,f.transport,{clock:f.clock});
  const running=rt.input(f.state.groupId,101,'我问守夜员信是谁送来的。','action','main-wait');
  try{await until(()=>main.calls.length===1);f.clock.advance(60_000);await until(()=>f.sent.length===1);expect(main.calls).toHaveLength(1);rt.pauseSession(f.state.groupId);await running;expect(f.store.state(f.state.id)?.status).toBe('paused');expect(f.store.state(f.state.id)?.version).toBe(1);expect(f.retracted).toHaveLength(1);release(mainPlan());await Bun.sleep(2);expect(f.store.state(f.state.id)?.version).toBe(1);expect(f.store.history(f.state.id)).toEqual([]);}
  finally{release(mainPlan());await rt.stopWaiting();f.db.close();}
});

test('waiting runtime: an unavailable optional model cannot change, downgrade or fail the formal Keeper decision',async()=>{
  const f=setup();f.db.run('DELETE FROM keeper_turns WHERE id=?',[f.turn.id]);let release!:(v:unknown)=>void;const gate=new Promise(resolve=>{release=resolve;}),main=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:gate),fast=new ScriptAI(()=>{throw Error('optional unavailable');}),rt=runtime(f,main);rt.setWaitingPresentation(fast,f.transport,{clock:f.clock});
  const result=rt.input(f.state.groupId,101,'我等守夜员回答。','action','fast-unavailable');
  try{await until(()=>main.calls.length===1);f.clock.advance(60_000);await until(()=>fast.calls.length===1);await until(()=>f.db.query<{status:string},[]>('SELECT status FROM keeper_wait_notices').get()?.status==='rejected');expect(main.calls).toHaveLength(1);release(mainPlan());await result;expect(main.calls).toHaveLength(2);expect(f.store.turn(`keeper-input:${f.state.id}:fast-unavailable`)?.status).toBe('committed');expect(f.store.state(f.state.id)?.version).toBe(1);expect(f.sent).toHaveLength(0);}
  finally{release(mainPlan());await rt.stopWaiting();f.db.close();}
});

test('waiting runtime: an already-started notice is resolved and retracted before the formal result commits',async()=>{
  const f=setup();f.db.run('DELETE FROM keeper_turns WHERE id=?',[f.turn.id]);let releaseMain!:(v:unknown)=>void,releaseSend!:(v:number)=>void;
  const gate=new Promise(resolve=>{releaseMain=resolve;}),wire=new Promise<number>(resolve=>{releaseSend=resolve;}),order:string[]=[],main=new ScriptAI(s=>s.includes('独立 CoC 回合事务')?approved:gate),rt=runtime(f,main);
  rt.setWaitingPresentation(f.ai,{send:async()=>{order.push('send-start');return wire;},retract:async()=>{order.push('retract');}},{clock:f.clock});const running=rt.input(f.state.groupId,101,'我等守夜员回答。','action','main-order').then(x=>{order.push('main-return');return x;});
  try{await until(()=>main.calls.length===1);f.clock.advance(60_000);await until(()=>order.includes('send-start'));releaseMain(mainPlan());await until(()=>main.calls.length===2);expect(f.store.state(f.state.id)?.version).toBe(0);releaseSend(77);await running;expect(order).toEqual(['send-start','retract','main-return']);expect(f.store.state(f.state.id)?.version).toBe(1);expect(f.store.history(f.state.id).some(h=>h.content.includes(candidate().text))).toBe(false);}
  finally{releaseMain(mainPlan());releaseSend(77);await rt.stopWaiting();f.db.close();}
});
