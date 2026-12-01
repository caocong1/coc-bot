import { expect, test } from 'bun:test';
import { applyReceipt, makeRuleReceipt, type Random } from '../../src/keeper/rules';
import { validateScenario } from '../../src/keeper/scenario';
import { fixture, input } from './fixtures';
import { chaseActionBudget } from '../../src/keeper/chase';

function setup() {
  const f=fixture();f.state.players[0].mov=8;f.state.players[0].attributes.dex=70;f.state.players[0].attributes.con=60;f.state.players[0].skills['攀爬']=30;
  f.pack=structuredClone(f.pack);f.pack.npcs.push({id:'hunter',name:'追兵',sceneId:'hall',description:'追兵站在身后。',motive:'捕获入侵者',knowledge:[],refs:['radio-hall'],combat:{hp:20,dex:50,fighting:70,dodge:40,armor:0,damage:'1d6',damageBonus:'0',impale:false,attacks:1},chase:{mov:9,dex:50,con:70,build:1,skills:{攀爬:40}}});
  f.pack.chases=[{id:'escape',name:'山路逃亡',length:10,escapeAt:[10],refs:['radio-hall'],obstacles:[{id:'mud',name:'湿滑沟坎',at:3,kind:'hazard',skills:['攀爬'],difficulty:'regular',damage:'1',refs:['radio-hall']},{id:'gate',name:'关闭木门',at:5,kind:'barrier',skills:['攀爬'],difficulty:'regular',damage:'0',hp:5,refs:['radio-hall']}],shortcuts:[{from:2,to:4,refs:['radio-hall']}]}];
  f.pack=validateScenario(f.pack).pack;return f;
}
function start(f:ReturnType<typeof setup>,rng:Random=()=>20) {
  const r=makeRuleReceipt('chase_start',{key:'start',routeId:'escape',participants:[{id:'pc:101',side:'fleeing'},{id:'npc:hunter',side:'pursuer'}],reason:'玩家明确向山路逃离追兵'},f.state,input('start'),f.pack,rng);applyReceipt(f.state,r);return r;
}
function act(f:ReturnType<typeof setup>,actions:unknown[],rng:Random=()=>20,id='run') {
  const r=makeRuleReceipt('chase_round',{key:id,actions,reason:'按已经声明的方法执行本轮追逃'},f.state,input(id),f.pack,rng);applyReceipt(f.state,r);return r;
}

test('chase: source stats, speed check, two-location gap, relative MOV actions and DEX',()=>{
  const f=setup();try{start(f);const c=f.state.chase!;expect(c.order).toEqual(['pc:101','npc:hunter']);expect(c.participants.map(p=>[p.position,p.actions])).toEqual([[2,1],[0,2]]);expect(c.round).toBe(1);}finally{f.db.close();}
});

test('chase: only a completed initiative round advances the frozen game clock once',()=>{
  const f=setup();try{f.pack.clocks[0].everyMinutes=.1;start(f);expect(f.state.chase?.roundSeconds).toBe(6);
    act(f,[{actorId:'pc:101',action:'wait'}]);expect(f.state.elapsedMinutes).toBe(0);
    act(f,[{actorId:'npc:hunter',action:'wait'}]);expect(f.state.elapsedMinutes).toBe(.1);expect(f.state.clocks.flood).toBe(1);expect(f.state.medicalRound).toBe(1);
    delete f.state.chase!.roundSeconds;
    act(f,[{actorId:'pc:101',action:'wait'},{actorId:'npc:hunter',action:'wait'}]);expect(f.state.elapsedMinutes).toBe(.1);expect(f.state.medicalRound).toBe(2);
  }finally{f.db.close();}
});
test('chase: faster fleeing character escapes in speed comparison without a forced race',()=>{
  const f=setup();try{f.state.players[0].mov=11;start(f);expect(f.state.chase).toBeNull();}finally{f.db.close();}
});
test('chase: a slow pursuer is excluded before positions, initiative and movement actions are allocated',()=>{
  const f=setup();try{const slow=structuredClone(f.pack.npcs.at(-1)!);slow.id='slow-hunter';slow.chase!.mov=7;slow.chase!.dex=99;f.pack.npcs.push(slow);
    applyReceipt(f.state,makeRuleReceipt('chase_start',{key:'start',routeId:'escape',participants:[{id:'pc:101',side:'fleeing'},{id:'npc:hunter',side:'pursuer'},{id:'npc:slow-hunter',side:'pursuer'}],reason:'各人已明确进入同一追逃'},f.state,input('start'),f.pack,()=>20));
    const c=f.state.chase!;expect(c.order).toEqual(['pc:101','npc:hunter']);expect(c.participants.find(p=>p.id==='npc:slow-hunter')?.status).toBe('out');expect(c.participants.filter(p=>p.status==='active').map(p=>[p.position,p.actions])).toEqual([[2,1],[0,2]]);
  }finally{f.db.close();}
});
test('chase: a faster investigator may explicitly remain with a threatened companion instead of being forced to escape',()=>{
  const f=setup();try{f.state.players[0].mov=11;f.state.players[1].mov=8;f.state.players[1].attributes.con=60;
    applyReceipt(f.state,makeRuleReceipt('chase_start',{key:'start',routeId:'escape',participants:[{id:'pc:101',side:'fleeing',escapeIfFaster:false},{id:'pc:102',side:'fleeing'},{id:'npc:hunter',side:'pursuer'}],reason:'101本人明确不丢下102独自甩脱'},f.state,input('start'),f.pack,()=>20));
    expect(f.state.chase?.participants.find(p=>p.id==='pc:101')?.status).toBe('active');expect(f.state.chase?.participants.find(p=>p.id==='pc:101')?.actions).toBe(4);expect(f.state.chase?.participants.find(p=>p.id==='npc:hunter')?.status).toBe('active');
  }finally{f.db.close();}
});
test('chase: an invalid escape choice is rejected before any speed roll',()=>{
  const f=setup();try{let draws=0;expect(()=>makeRuleReceipt('chase_start',{key:'start',routeId:'escape',participants:[{id:'pc:101',side:'fleeing',escapeIfFaster:'false'},{id:'npc:hunter',side:'pursuer'}],reason:'不接受字符串冒充选择'},f.state,input('start'),f.pack,()=>{draws++;return 20;})).toThrow('布尔');expect(draws).toBe(0);}finally{f.db.close();}
});
test('chase: all participants are validated before any speed die',()=>{
  const f=setup();let rolls=0;try{delete f.pack.npcs.at(-1)!.chase;expect(()=>start(f,()=>{rolls++;return 20;})).toThrow('来源明确');expect(rolls).toBe(0);}finally{f.db.close();}
});
test('chase: failed hazard crosses the location, applies injury and carries delay across rounds',()=>{
  const f=setup();try{start(f);const hp=f.state.players[0].hp;act(f,[{actorId:'pc:101',action:'move',skill:'攀爬'}],(min,max)=>max===100?80:max);const pc=f.state.chase!.participants[0];expect(pc.position).toBe(3);expect(pc.delay).toBe(3);expect(f.state.players[0].hp).toBe(hp-1);act(f,[{actorId:'npc:hunter',action:'move'},{actorId:'npc:hunter',action:'move'}]);expect(f.state.chase!.round).toBe(2);expect(f.state.chase!.participants[0].delay).toBe(2);expect(f.state.chase!.order[f.state.chase!.index]).toBe('npc:hunter');}finally{f.db.close();}
});
test('chase: declared source-backed shortcut is effective and not secretly blocked to force pressure',()=>{
  const f=setup();try{start(f);act(f,[{actorId:'pc:101',action:'move',to:4}],()=>{throw Error('no obstacle no dice');});expect(f.state.chase!.participants[0].position).toBe(4);expect(f.state.players[0].hp).toBe(f.state.players[0].hpMax);}finally{f.db.close();}
});
test('chase: failed barrier stays on same side; weapon breaking preserves barrier HP for everyone',()=>{
  const f=setup();try{start(f);f.state.chase!.participants[0].position=4;act(f,[{actorId:'pc:101',action:'move',skill:'攀爬'}],(min,max)=>max===100?80:min);expect(f.state.chase!.participants[0].position).toBe(4);expect(f.state.chase!.barrierHp.gate).toBe(5);
    f.state.chase!.index=0;f.state.chase!.participants[0].remaining=1;f.state.chase!.participants[0].delay=0;act(f,[{actorId:'pc:101',action:'break',weapon:'unarmed'}],(min,max)=>max);expect(f.state.chase!.barrierHp.gate).toBeLessThan(5);expect(f.state.chase!.participants[0].position).toBe(4);
  }finally{f.db.close();}
});
test('chase: reward dice cost additional actions, cannot spend future actions',()=>{
  const f=setup();let rolls=0;try{start(f);expect(()=>act(f,[{actorId:'pc:101',action:'move',skill:'攀爬',spend:1}],()=>{rolls++;return 20;})).toThrow('行动点不足');expect(rolls).toBe(0);}finally{f.db.close();}
});

test('chase budget: surplus AP does not grant another escape, and the rejection preserves state and entropy',()=>{
  const f=setup();try{start(f);const c=f.state.chase!,p=c.participants[0];p.actions=2;p.remaining=1;p.attacks=1;c.participants[1].position=p.position;
    f.state.bites=[{npcId:'hunter',targetUserId:101,strength:90,damage:'1d3',attachedRound:1}];
    const before=structuredClone(f.state),budget=chaseActionBudget(f.state,f.pack)!;
    expect(budget.attackActions).toContain('escape_bite');expect(budget.currentActorId).toBe('pc:101');
    expect(budget.participants[0]).toMatchObject({remainingActions:1,attackAllowance:{used:1,limit:1,remaining:0}});
    let draws=0;expect(()=>act(f,[{actorId:'pc:101',action:'escape_bite',targetId:'npc:hunter',attackId:'bite'}],()=>{draws++;return 20;})).toThrow('不能用多余行动点超过每轮攻击次数');
    expect(draws).toBe(0);expect(f.state).toEqual(before);
    f.pack.npcs.at(-1)!.combat!.attacks=3;expect(chaseActionBudget(f.state,f.pack)!.participants[1].attackAllowance.limit).toBe(3);
    f.pack.npcs.at(-1)!.combat!.firearm=true;expect(chaseActionBudget(f.state,f.pack)!.participants[1].attackAllowance.limit).toBe(1);
    expect(chaseActionBudget({...f.state,chase:null},f.pack)).toBeNull();
  }finally{f.db.close();}
});
test('chase: no teammate control, teleport, ordinary check or pushed roll bypass',()=>{
  const f=setup();try{start(f);expect(()=>act(f,[{actorId:'pc:102',action:'move'}])).toThrow('其他PC');expect(()=>act(f,[{actorId:'pc:101',action:'move',to:6}])).toThrow('捷径');expect(()=>makeRuleReceipt('check',{key:'x',skill:'敏捷',difficulty:'regular',bonus:0,purpose:'绕过追逐',success:'逃掉',failure:'受伤',pushFailure:'逃掉',category:'skill'},f.state,input(),f.pack)).toThrow('专用工具');expect(()=>makeRuleReceipt('resolve_failure',{key:'x',choice:'push',method:'再跑一次'},f.state,input('push','再跑一次','push'),f.pack)).toThrow('追逐中');}finally{f.db.close();}
});
test('chase: co-location opens an attack, never auto-capture; NPC defense waits for own player input',()=>{
  const f=setup();try{start(f);f.state.players[0].skills['闪避']=70;f.state.chase!.participants[0].position=2;f.state.chase!.participants[1].position=2;f.state.chase!.index=1;
    act(f,[{actorId:'npc:hunter',action:'attack',targetId:'pc:101'}],()=>{throw Error('attack declaration is not a die');},'attack');expect(f.state.players[0].hp).toBe(f.state.players[0].hpMax);expect(f.state.chase!.pendingCombat?.pending?.targetUserId).toBe(101);
    expect(()=>makeRuleReceipt('chase_defend',{key:'defend',defense:'dodge',weapon:'unarmed',reason:'自主防御'},f.state,input('attack'),f.pack,()=>20)).toThrow('后续输入');
    const defended=makeRuleReceipt('chase_defend',{key:'defend',defense:'dodge',weapon:'unarmed',reason:'自主闪避'},f.state,input('defend','我侧身闪避'),f.pack,(min,max)=>Math.min(20,max));applyReceipt(f.state,defended);expect(f.state.chase?.pendingCombat).toBeNull();expect(f.state.players[0].hp).toBe(f.state.players[0].hpMax);
  }finally{f.db.close();}
});
