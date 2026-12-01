import { expect, test } from 'bun:test';
import { AgentKeeperClient,keeperWorkerProvider,type AgentKeeperOptions } from '../../src/keeper/AgentKeeperClient';
import type { AcpClientOptions, AcpProcess, AcpConfigOption } from '../../src/chat/acp/AcpClient';
import type { TaskWorkerProvider } from '../../src/chat/harness/LocalWorkerClient';
import type { WorkerSpec } from '../../src/chat/harness/TaskTypes';
import { keeperChat } from '../../src/keeper/model';
import { parseReview } from '../../src/keeper/review';
import { fixture, input, proposal, ScriptAI } from './fixtures';
import { KeeperHarness } from '../../src/keeper/harness';
import { compileScenario, validateScenario } from '../../src/keeper/scenario';
import { parseProposal, reduceTurn, visibleView } from '../../src/keeper/reducer';
import {KeeperCodexBridge} from '../../src/keeper/CodexReviewBridge';

/** Wire peer exercises the real ACP client, error notifications, deadlines and disposal. */
function streamPeer(mode:'recover'|'terminal'|'partial'|'wait'|'unknown') {
  let output!:ReadableStreamDefaultController<Uint8Array>,killed=false,finish!:(code:number)=>void,sessions=0;
  const stdout=new ReadableStream<Uint8Array>({start(c){output=c;}}),exited=new Promise<number>(r=>{finish=r;});
  const emit=(v:unknown)=>{if(!killed)output.enqueue(Buffer.from(JSON.stringify(v)+'\n'));};
  const process:AcpProcess={stdout,stderr:new ReadableStream<Uint8Array>({start(c){c.close();}}),exited,get killed(){return killed;},get exitCode(){return killed?0:null;},
    stdin:{write(data:string){for(const line of data.trim().split('\n')){const r=JSON.parse(line);if(r.id===undefined)continue;queueMicrotask(()=>{
      if(killed)return;if(r.method!=='session/prompt'){emit({id:r.id,result:r.method==='session/new'?{sessionId:`stream-${++sessions}`,configOptions:[{id:'model',currentValue:'configured-codex'}]}:{}});return;}
      const sessionId=r.params.sessionId,update=(v:unknown)=>emit({method:'session/update',params:{sessionId,update:v}});
      if(mode==='partial')update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"approved":'}});
      update({sessionUpdate:'worker_error',error:{code:'stream_disconnected'},...(mode==='unknown'?{}:{willRetry:mode!=='terminal'})});
      if(mode==='recover')setTimeout(()=>{update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"approved":true,"issues":[]}'}});emit({id:r.id,result:{stopReason:'end_turn'}});},10);
    });}},flush(){}},kill(){if(!killed){killed=true;output.close();finish(0);}}};
  return{process,sessions:()=>sessions};
}
function streamBridge(mode:Parameters<typeof streamPeer>[0]){
  const peers:ReturnType<typeof streamPeer>[]=[],purged:WorkerSpec[]=[];
  const provider:TaskWorkerProvider={capabilities:{browser:false,publicPreview:false,codex:true},probe:async()=>{},spawn:async()=>{const p=streamPeer(mode);peers.push(p);return p.process;},list:async()=>[],read:async()=>new Uint8Array(),cleanup:async()=>{},purge:async s=>{purged.push(s);}};
  return{bridge:new KeeperCodexBridge(provider,'configured-codex'),peers,purged};
}
const streamJob={groupId:990001,kind:'think' as const,prompt:'独立复核当前候选',effort:'high' as const,model:'configured-codex',timeoutMs:1000};

test('Codex stream: a retryable zero-text error can recover within the same deadline, with fresh review sessions',async()=>{
  const f=streamBridge('recover');try{for(let n=0;n<2;n++)expect((await f.bridge.run(streamJob)).messages).toEqual(['{"approved":true,"issues":[]}']);
    expect(f.peers).toHaveLength(1);expect(f.peers[0].sessions()).toBe(2);expect(f.bridge.timings.every(t=>t.stages.streamRetryErrors===1&&!t.stages.terminalStreamErrors)).toBe(true);
  }finally{await f.bridge.stop();}expect(f.purged).toHaveLength(1);
});
test('Codex stream: terminal, unknown-retry and interrupted partial replies never become an approved result',async()=>{
  for(const mode of ['terminal','unknown','partial'] as const){const f=streamBridge(mode);try{await expect(f.bridge.run(streamJob)).rejects.toThrow('stream_disconnected');expect(f.bridge.timings[0].stages.terminalStreamErrors).toBe(1);expect(f.peers[0].process.killed).toBe(true);expect(f.purged).toHaveLength(1);}finally{await f.bridge.stop();}}
});
test('Codex stream: upstream retry does not remove the caller deadline or cancellation',async()=>{
  for(const cancelled of [true,false]){const f=streamBridge('wait'),controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    if(cancelled)timer=setTimeout(()=>controller.abort(Error('player paused')),30);
    try{await expect(f.bridge.run(streamJob,controller.signal)).rejects.toThrow('Codex裁定未完成');expect(f.bridge.timings[0].stages.streamRetryErrors).toBe(1);expect(f.peers[0].process.killed).toBe(true);expect(f.purged).toHaveLength(1);}finally{clearTimeout(timer);await f.bridge.stop();}
  }
});

function rig(wait=false,maxRequests?:number,reuseProcess=false,startGate?:Promise<void>,warmCodex?:()=>Promise<void>,extra:Partial<AgentKeeperOptions>={}) {
  const spawned:Array<{spec:WorkerSpec;rules:string}>=[],purged:WorkerSpec[]=[],sessions:Array<{cwd:string;servers:unknown[]}>=[];
  const settings:Array<[string,string]>=[],reviews:Array<{group:number;prompt:string;signal?:AbortSignal}>=[],sessionOptions:AcpClientOptions[]=[];
  let probes=0,failReview=false,failPrimary=false,stopped=0;
  const provider:TaskWorkerProvider={
    probe:async()=>{probes++;},
    spawn:async(spec,rules)=>{spawned.push({spec,rules});return {kill:()=>{}} as AcpProcess;},
    list:async()=>[],read:async()=>new Uint8Array(),cleanup:async()=>{},purge:async(spec)=>{purged.push(spec);},
  };
  const createSession=(options:AcpClientOptions)=>{
    sessionOptions.push(options);
    let rejectPrompt:((error:Error)=>void)|undefined;
    const configs:AcpConfigOption[]=[
      {id:'model',currentValue:'swe-2',options:[{value:'swe-2'}]},
      {id:'thought_level',currentValue:'high',options:[{value:'medium'},{value:'high'}]},
      {id:'mode',currentValue:'agent',options:[{value:'chat'}]},
      {id:'speed',currentValue:'fast',options:[{value:'standard'},{value:'fast'}]},
    ];
    return {
      start:async()=>{if(failPrimary)throw new Error('SWE unavailable');if(startGate)await startGate;await options.spawn!();},
      stop:()=>{stopped++;rejectPrompt?.(new Error('stopped'));},
      newSession:async(cwd:string,servers:unknown[])=>{sessions.push({cwd,servers});return {sessionId:crypto.randomUUID(),configOptions:configs};},
      getConfigOptions:()=>configs,
      setConfigOption:async(_session:string,id:string,value:string)=>{settings.push([id,value]);configs.find(o=>o.id===id)!.currentValue=value;return configs;},
      prompt:async(...args:Parameters<import('../../src/chat/acp/AcpClient').AcpClient['prompt']>)=>{
        expect(options.onPermission({sessionId:'x',toolCall:{name:'QQ'},options:[]})).toEqual({allow:false,reason:expect.any(String)});
        if(wait)return new Promise<string>((_,reject)=>{rejectPrompt=reject;});
        args[2]!({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"tool":"propose","args":{}}'}});
        return 'end_turn';
      },
    };
  };
  const client=new AgentKeeperClient({provider,model:'swe-2',reviewModel:'configured-codex',createSession,timeoutMs:1000,primaryTimeoutMs:startGate?30:undefined,maxRequests,reuseProcess,warmCodex,reviewer:{
    reviewDecision:async(group,prompt,_images,signal)=>{
      reviews.push({group,prompt,signal});if(failReview)throw new Error('review unavailable');
      return prompt.startsWith('备用主持请求')?'{"tool":"propose","args":{}}':'{"approved":true,"issues":[]}';
    },
  },...extra});
  return {client,provider,spawned,purged,sessions,settings,reviews,sessionOptions,probes:()=>probes,stopped:()=>stopped,failReview:()=>{failReview=true;},failPrimary:()=>{failPrimary=true;}};
}

test('waiting transport: primary initialization timeout can finish on its own Codex client with low effort and a real fallback audit',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),r=rig(false,6,true,gate,undefined,{primaryTimeoutMs:15});
  const scope={groupId:990001,sessionId:'optional-wait',turnId:'pending-1',phase:'waiting-draft',effort:'low' as const};
  try{
    await expect(r.client.keeperChat('kp.chat',[{role:'system',content:'只生成本次等待场景JSON'},{role:'user',content:'{}'}],scope)).resolves.toBe('{"approved":true,"issues":[]}');
    expect(r.client.attempts.map(a=>({engine:a.engine,effort:a.effort,ok:a.ok,fallback:a.fallback}))).toEqual([{engine:'swe',effort:'low',ok:false,fallback:false},{engine:'codex',effort:'low',ok:true,fallback:true}]);
    expect(r.reviews[0].prompt).toStartWith('场景等待旁白请求');
    await r.client.keeperChat('kp.chat',[{role:'system',content:'独立复核等待候选'},{role:'user',content:'{}'}],{...scope,phase:'waiting-review'});
    expect(r.client.attempts.at(-1)?.engine).toBe('codex');expect(r.reviews[1].prompt).toStartWith('场景等待旁白独立复核请求');
    expect(r.client.keeperAttempts(scope).every(a=>a.sessionId==='optional-wait'&&a.turnId==='pending-1')).toBe(true);
  }finally{release();await r.client.stop();}
});
const messages=(text:string)=>[{role:'system' as const,content:text},{role:'user' as const,content:'{"input":"RP"}'}];

test('both Keeper engines share one in-flight isolation probe and a failed probe remains retryable',async()=>{
  const r=rig();let calls=0,fail=true;r.provider.probe=async()=>{calls++;await Promise.resolve();if(fail)throw Error('unavailable isolation');};const provider=keeperWorkerProvider(r.provider);
  try{const failed=await Promise.allSettled([provider.probe(),provider.probe()]);expect(failed.every(r=>r.status==='rejected')).toBe(true);expect(calls).toBe(1);fail=false;await Promise.all([provider.probe(),provider.probe()]);await provider.probe();expect(calls).toBe(2);expect(provider.capabilities).toBe(r.provider.capabilities);}finally{await r.client.stop();}
});

test('speculative review warmup waits for primary session readiness and is absent on review-only calls',async()=>{
  let warm=0;const r=rig(false,undefined,true,undefined,async()=>{expect(r.sessions).toHaveLength(1);warm++;});
  try{await r.client.keeperChat('kp.guardrail',messages('review'),{groupId:123});expect(warm).toBe(0);await r.client.keeperChat('kp.chat',messages('RP'),{groupId:123});expect(warm).toBe(1);}finally{await r.client.stop();}
});

test('Keeper uses chat credentials with fresh isolated SWE sessions and configured Codex review',async()=>{
  const r=rig();
  await keeperChat(r.client,'ignored-api-model','kp.chat',messages('director secret'),{groupId:123,effort:'medium'});
  await keeperChat(r.client,'ignored-api-model','kp.chat',messages('public narrator only'),{groupId:123});
  await keeperChat(r.client,'ignored-api-model','kp.guardrail',messages('review contract'),{groupId:456});
  expect(r.probes()).toBe(1);expect(r.spawned).toHaveLength(2);expect(r.purged).toHaveLength(2);
  expect(r.spawned[0].spec.taskId).not.toBe(r.spawned[1].spec.taskId);
  expect(r.spawned.every(row=>row.spec.role==='review'&&row.spec.model==='swe-2'&&row.spec.groupId===123)).toBe(true);
  expect(r.spawned[1].rules).not.toContain('director secret');
  expect(r.sessions.every(s=>s.cwd==='/workspace'&&s.servers.length===0)).toBe(true);
  expect(r.settings).toContainEqual(['speed','standard']);expect(r.settings).toContainEqual(['thought_level','medium']);
  expect(r.reviews).toHaveLength(1);expect(r.reviews[0].group).toBe(456);expect(r.reviews[0].prompt).toContain('review contract');
  await r.client.stop();
});

test('Unavailable independent review fails closed without asking the author to approve itself',async()=>{
  const r=rig();r.failReview();
  await expect(r.client.keeperChat('kp.guardrail',messages('review'),{groupId:123})).rejects.toThrow('review unavailable');
  expect(r.spawned).toHaveLength(0);await r.client.stop();
});

test('SWE outage uses Codex as an audited candidate and still requires a separate independent review call',async()=>{
  const r=rig();r.failPrimary();const scope={groupId:123,sessionId:'game',turnId:'turn'};
  expect(await r.client.keeperChat('kp.chat',messages('director'),scope)).toContain('propose');
  expect(await r.client.keeperChat('kp.chat',messages('narrator'),scope)).toContain('propose');
  await r.client.keeperChat('kp.guardrail',messages('independent review'),scope);
  const attempts=r.client.keeperAttempts(scope);
  expect(attempts.map(a=>[a.engine,a.ok,a.fallback])).toEqual([['swe',false,false],['codex',true,true],['codex',true,true],['codex',true,false]]);
  expect(r.reviews).toHaveLength(3);expect(r.reviews[2].prompt).toContain('独立复核请求');
  await r.client.stop();
});

test('Evaluation request budget counts a failed primary attempt before any paid fallback',async()=>{
  const r=rig(false,1);r.failPrimary();
  await expect(r.client.keeperChat('kp.chat',messages('director'),{groupId:123})).rejects.toThrow('SWE unavailable');
  expect(r.client.attempts).toHaveLength(1);expect(r.reviews).toHaveLength(0);await r.client.stop();
});

test('Cancellation stops the active SWE worker, purges it and prevents a cancelled queued call from spawning',async()=>{
  const r=rig(true),active=new AbortController(),queued=new AbortController();
  const first=r.client.keeperChat('kp.chat',messages('active'),{groupId:123,signal:active.signal});
  const firstResult=first.catch(error=>error);
  for(let i=0;i<30&&r.sessions.length===0;i++)await Bun.sleep(1);
  const second=r.client.keeperChat('kp.chat',messages('queued'),{groupId:456,signal:queued.signal});
  const secondResult=second.catch(error=>error);
  queued.abort(new Error('cancel queued'));expect((await secondResult).message).toBe('cancel queued');
  active.abort(new Error('cancel active'));expect((await firstResult).message).toBe('cancel active');await r.client.stop();
  expect(r.spawned).toHaveLength(1);expect(r.purged).toHaveLength(1);expect(r.stopped()).toBeGreaterThan(0);
});

test('Stopped Keeper rejects later work before probing or spawning a worker',async()=>{
  const r=rig();await r.client.stop();
  await expect(r.client.keeperChat('kp.opening',messages('compile'))).rejects.toThrow('已停止');
  expect(r.probes()).toBe(0);
});

test('quality defaults keep high reasoning and a long primary deadline while explicit cancellation still works',async()=>{
  const r=rig(true,undefined,false,undefined,undefined,{timeoutMs:undefined,primaryTimeoutMs:undefined}),controller=new AbortController();
  const result=r.client.keeperChat('kp.chat',messages('quality reasoning'),{groupId:123,signal:controller.signal}).catch(e=>e);
  try{for(let i=0;i<100&&!r.sessions.length;i++)await Bun.sleep(1);expect(r.sessionOptions[0].requestTimeoutMs).toBeGreaterThanOrEqual(600_000);expect(r.client.attempts[0].effort).toBe('high');expect(r.settings.some(([id,value])=>id==='thought_level'&&value!=='high')).toBe(false);controller.abort(Error('explicit pause'));expect((await result).message).toBe('explicit pause');expect(r.reviews).toHaveLength(0);}
  finally{controller.abort();await r.client.stop();}
});

test('an optional fast-model failure cannot consume the main Codex fallback queue',async()=>{
  const r=rig(false,undefined,true,undefined,undefined,{fallbackEnabled:false});r.failPrimary();
  try{await expect(r.client.keeperChat('kp.chat',messages('optional atmosphere'),{groupId:123,phase:'waiting-draft',effort:'low'})).rejects.toThrow('SWE unavailable');expect(r.reviews).toHaveLength(0);expect(r.client.attempts).toHaveLength(1);expect(r.client.attempts[0].effort).toBe('low');}
  finally{await r.client.stop();}
});

test('pooled Keeper reuses only the isolated process and starts a fresh session for each request',async()=>{
  const r=rig(false,undefined,true);
  try {await r.client.keeperChat('kp.chat',messages('first-secret'),{groupId:123});await r.client.keeperChat('kp.chat',messages('second-contract'),{groupId:123});expect(r.spawned).toHaveLength(1);expect(r.sessions).toHaveLength(2);expect(r.spawned[0].rules).not.toContain('first-secret');expect(r.purged).toHaveLength(0);}
  finally{await r.client.stop();}expect(r.purged).toHaveLength(1);
});
test('slow cleanup is off the fallback response path but stop waits for it',async()=>{
  const r=rig(false,undefined,true);let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});r.provider.cleanup=async()=>gate;r.failPrimary();
  try {const result=await Promise.race([r.client.keeperChat('kp.chat',messages('contract'),{groupId:123}),Bun.sleep(250).then(()=>{throw Error('cleanup blocked response');})]);expect(result).toContain('propose');expect(r.purged).toHaveLength(0);}
  finally{release();await r.client.stop();}expect(r.purged).toHaveLength(1);
});
test('semantic revisions stay with the configured primary and do not masquerade as a transport failure',async()=>{
  const r=rig();try {await r.client.keeperChat('kp.chat',messages('concrete repair issues'),{groupId:123,phase:'transaction-repair'});expect(r.spawned).toHaveLength(1);expect(r.reviews).toHaveLength(0);expect(r.client.attempts.map(a=>[a.engine,a.fallback])).toEqual([['swe',false]]);}finally{await r.client.stop();}
});
test('primary deadline covers stalled startup, and a late start cannot spawn after fallback',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});const r=rig(false,undefined,true,gate);
  try{const result=await Promise.race([r.client.keeperChat('kp.chat',messages('bounded request'),{groupId:123}),Bun.sleep(250).then(()=>{throw Error('startup ignored deadline');})]);expect(result).toContain('propose');expect(r.client.attempts[0].error).toContain('超时');expect(r.spawned).toHaveLength(0);release();await Bun.sleep(5);expect(r.spawned).toHaveLength(0);}finally{release();await r.client.stop();}
});

test('Narration corrections can only quote the same audience draft, not inject secret facts',()=>{
  const draft={publicText:'你怀里的公文袋已经受潮。',privateTexts:[{userId:101,text:'只有林远看见的纸条。'},{userId:102,text:'只有周宁听见的口令。'}]};
  const allowed=parseReview({approved:false,issues:['没有授权道具受潮'],corrections:[{audience:'all',remove:['你怀里的公文袋已经受潮。']}]},draft);
  expect(allowed.corrections[0].remove).toEqual(['你怀里的公文袋已经受潮。']);
  for(const [audience,text] of [['all','幕后真相'],['all','只有林远看见的纸条。'],[101,'只有周宁听见的口令。'],[999,'你怀里的公文袋已经受潮。']] as const) {
    expect(()=>parseReview({approved:false,issues:['bad'],corrections:[{audience,remove:[text]}]},draft)).toThrow();
  }
  expect(()=>parseReview({approved:true,issues:[],corrections:[{audience:'all',remove:['公文袋']}]},draft)).toThrow();
});

test('Real harness sends exact rejected narration spans to a new draft without review-only information',async()=>{
  const f=fixture();f.store.create(f.state);let reviews=0,render=0;
  const ai=new ScriptAI((system,payload)=>{
    if(system.includes('独立的 CoC 主持验收者')) {
      reviews++;
      return reviews===1?{approved:false,issues:['幕后复核专用内容：不要放入叙述上下文'],corrections:[{audience:'all',remove:['你的公文袋已经受潮。']}]}:{approved:true,issues:[],corrections:[]};
    }
    if(system.includes('桌面的叙述者')) {
      render++;
      if(render===1)return {text:'你的公文袋已经受潮。'};
      expect(payload.revision.rejectedSpans).toEqual(['你的公文袋已经受潮。']);
      expect(JSON.stringify(payload)).not.toContain('幕后复核专用内容');
      return {text:'门厅里传来普通的电机低鸣。'};
    }
    return {tool:'propose',args:proposal()};
  });
  const harness=new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex'});
  const turn=f.store.newTurn(f.state,input());
  const result=await harness.run(f.state,f.pack,turn);
  expect(result.draft.publicText).not.toContain('公文袋');expect(reviews).toBe(2);f.db.close();
});

test('Scenario compilation repairs explicit provenance feedback and independently reviews the complete new pack',async()=>{
  const f=fixture();let compiles=0,reviews=0;
  const ai=new ScriptAI((system,payload)=>{
    if(system.includes('来源复核者')) {
      reviews++;expect(payload.sources).toEqual(f.pack.sources);
      return reviews===1?{approved:false,issues:['保留原文明确的期限，不要增加自动成功条件']}:{approved:true,issues:[]};
    }
    compiles++;
    if(compiles===2){expect(payload.revision.issues).toEqual(['保留原文明确的期限，不要增加自动成功条件']);expect(payload.sources).toEqual(f.pack.sources);}
    return f.pack;
  });
  const result=await compileScenario(ai,'swe','test',f.pack.sources);
  expect(result.pack.sources).toEqual(f.pack.sources);expect(compiles).toBe(2);expect(reviews).toBe(2);f.db.close();
});

test('Scenario compilation does not turn a transport failure into three automatic requests',async()=>{
  const f=fixture();const ai=new ScriptAI(()=>{throw new Error('model unavailable');});
  await expect(compileScenario(ai,'swe','test',f.pack.sources)).rejects.toThrow('model unavailable');
  expect(ai.calls).toHaveLength(1);f.db.close();
});

test('Split-scene private discovery is delivered privately without asking a public narrator to guess the outcome',async()=>{
  const f=fixture();f.store.create(f.state);let narrated=0;
  const ai=new ScriptAI((system,payload)=>{
    if(system.includes('独立的 CoC 主持验收者')) {
      expect(payload.draft.publicText).toBe('');return {approved:true,issues:[],corrections:[]};
    }
    if(system.includes('桌面的叙述者')) {
      narrated++;expect(payload.audience).toBe(101);
      expect(JSON.stringify(payload.known)).toContain('先恢复接地桥');
      return {text:'设备说明要求：戴绝缘手套，先恢复接地桥，再关闭主电源。'};
    }
    return {tool:'propose',args:proposal([
      {type:'move',users:[101],sceneId:'archive',reason:'玩家独自选择去查资料'},
      {type:'reveal',clueId:'clue-diagram',audience:[101],method:'针对性翻阅设备说明',reason:'实际阅读'},
    ])};
  });
  const harness=new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex'});
  const result=await harness.run(f.state,f.pack,f.store.newTurn(f.state,input('private-only','我去档案室读设备说明。')));
  expect(result.draft.publicText).toBe('');expect(result.draft.privateTexts).toHaveLength(1);expect(narrated).toBe(1);f.db.close();
});

test('Scenario material with unknown evidentiary relevance does not need a fabricated revelation link',()=>{
  const f=fixture(),pack=structuredClone(f.pack);pack.clues[0].revelationId=null;
  expect(validateScenario(pack).pack.clues[0].revelationId).toBeNull();
  pack.clues[0].revelationId='unknown-revelation';
  expect(()=>validateScenario(pack)).toThrow('clue-liang 引用未知结论 unknown-revelation');f.db.close();
});

test('An isolated PC can discuss an already known private fact without adding new facts or exposing it publicly',async()=>{
  const f=fixture();f.state.players[0].sceneId='archive';
  f.state.facts=[{id:'old-private',text:'私人金丝雀资料',audience:[101],refs:['radio-archive'],kind:'clue'}];f.store.create(f.state);
  const ai=new ScriptAI((system,payload)=>{
    if(system.includes('独立的 CoC 主持验收者'))return {approved:true,issues:[],corrections:[]};
    if(system.includes('桌面的叙述者')){expect(payload.audience).toBe(101);expect(JSON.stringify(payload.known)).toContain('私人金丝雀资料');return {text:'你记下了自己已经读到的内容。'};}
    return {tool:'propose',args:proposal()};
  });
  const harness=new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex'});
  const result=await harness.run(f.state,f.pack,f.store.newTurn(f.state,input('private-rp','我继续研究自己刚才读到的内容。')));
  expect(result.draft.publicText).toBe('');expect(result.draft.privateTexts.map(p=>p.userId)).toEqual([101]);f.db.close();
});

test('Runtime rendition and transcript color never acquire immutable source-clue authority through legacy flags',()=>{
  const f=fixture();const p=proposal([
    {type:'observe',text:'老梁用平常的语气问候。',audience:'all',refs:['radio-hall'],improvised:false,reason:'现场表演'},
    {type:'reveal',clueId:'clue-liang',audience:[101],method:'认真询问见闻',reason:'真实原有线索'},
  ]);
  const parsed=parseProposal(p,f.state),next=reduceTurn(f.state,f.pack,input(),parsed,[]);
  expect(parsed.operations[0]).not.toHaveProperty('improvised');
  expect(visibleView(next,f.pack,101).facts.map(f=>f.authority)).toEqual(['runtime-observation','source-clue']);
  expect(visibleView(next,f.pack).facts.map(f=>f.authority)).toEqual(['runtime-observation']);f.db.close();
});

test('An extra narration protocol field gets one bounded repair, with semantic review still required',async()=>{
  const f=fixture();f.store.create(f.state);let narrations=0,reviews=0;
  const ai=new ScriptAI((system,payload)=>{
    if(system.includes('独立的 CoC 主持验收者')){reviews++;return {approved:true,issues:[]};}
    if(system.includes('桌面的叙述者')) {
      narrations++;if(narrations===1)return {text:'门厅里很安静。',receipts:[]};
      expect(payload.formatRepair.error).toContain('未知字段');return {text:'门厅里很安静。'};
    }
    return {tool:'propose',args:proposal()};
  });
  const result=await new KeeperHarness(ai,f.store,{model:'swe',reviewModel:'codex'}).run(f.state,f.pack,f.store.newTurn(f.state,input()));
  expect(result.draft.publicText).toBe('门厅里很安静。');expect(narrations).toBe(2);expect(reviews).toBe(1);f.db.close();
});

test('Observe cannot disclose a private scene to absent PCs and public location labels cannot reveal secret destinations',()=>{
  const f=fixture();f.state.players[0].sceneId='archive';
  expect(()=>reduceTurn(f.state,f.pack,input(),proposal([{type:'observe',text:'私线金丝雀',audience:'all',refs:['radio-archive'],reason:'不应全员知道'}]),[])).toThrow('不能自动跨场景');
  expect(()=>reduceTurn(f.state,f.pack,input(),proposal([{type:'move',users:[102],sceneId:'archive',reason:'替队友跟随'}]),[])).toThrow('自己的PC');
  const own=visibleView(f.state,f.pack,101),other=visibleView(f.state,f.pack,102),publicView=visibleView(f.state,f.pack);
  expect(own.players[0].location).toBe('档案室');expect(other.players[0].location).toBe('分线中');
  expect(publicView.players.every(p=>p.location==='分线中')).toBe(true);
  f.store.create(f.state);const turn=f.store.newTurn(f.state,input());f.store.commit(turn,structuredClone(f.state),{publicText:'',privateTexts:[]},{});
  expect(f.db.query<{name:string},[string]>('SELECT name FROM kp_scenes WHERE session_id=?').get(f.state.id)?.name).toBe('分线中');f.db.close();
});

test('Same-millisecond messages retain insertion order in history and pending delivery regardless of message ID spelling',()=>{
  const f=fixture();f.store.create(f.state);
  for(const [id,text] of [['z-first','first input'],['a-second','second input']]) {
    const state=f.store.state(f.state.id)!,turn=f.store.newTurn(state,input(id,text));
    f.store.commit(turn,structuredClone(state),{publicText:`reply to ${text}`,privateTexts:[]},{});
  }
  f.db.run("UPDATE keeper_turns SET created_at='2026-11-06T00:00:00.000Z'");
  expect(f.store.undelivered(f.state.id).map(t=>t.input.text)).toEqual(['first input','second input']);
  expect(f.store.history(f.state.id).filter(m=>m.role==='user').map(m=>JSON.parse(m.content).text)).toEqual(['first input','second input']);f.db.close();
});
