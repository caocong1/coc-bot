import {expect,test} from 'bun:test';
import {fixture,input} from './fixtures';
import {applyReceipt,makeRuleReceipt,type Random} from '../../src/keeper/rules';
import {syncRescues} from '../../src/keeper/chase-rescue';

const noDice:Random=()=>{throw Error('这段安全移动不应取骰');};
function rig(actions=2){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.chases=[{id:'road',name:'救援测试路段',length:10,escapeAt:[10],obstacles:[],refs:[f.pack.sources[0].id]}];
  const [body,carrier]=f.state.players;body.hp=0;body.conditions=['昏迷'];carrier.attributes.str=80;body.attributes.siz=55;
  f.pack.npcs[0].chase={mov:9,dex:40,con:60,build:0,skills:{攀爬:20}};
  f.pack.npcs[0].combat={hp:20,dex:40,fighting:20,dodge:20,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:1};
  f.state.chase={routeId:'road',round:1,roundSeconds:6,order:['pc:102','npc:liang','pc:101'],index:0,barrierHp:{},defensesUsed:{},participants:[
    {id:'pc:101',side:'fleeing',mov:7,dex:50,position:3,actions:1,remaining:0,delay:0,attacks:0,status:'out'},
    {id:'pc:102',side:'fleeing',mov:8,dex:80,position:4,actions,remaining:actions,delay:0,attacks:0,status:'active'},
    {id:'npc:liang',side:'pursuer',mov:9,dex:40,position:2,actions:3,remaining:3,delay:0,attacks:0,status:'active'},
  ]};return f;
}
function act(f:ReturnType<typeof rig>,actions:unknown[],rng=noDice,id='step'){
  const r=makeRuleReceipt('chase_round',{key:'rule',actions,reason:'本用例预先固定的道路与搬运方法'},f.state,input(id,'我回去救他。','action',102),f.pack,rng);applyReceipt(f.state,r);return r;
}
function carry(f:ReturnType<typeof rig>,extra:Record<string,unknown>={}){return {actorId:'pc:102',action:'carry',targetId:'pc:101',moveCost:2,check:'none',refs:[f.pack.sources[0].id],reason:'此合成场地内可拖动同伴；每相邻位置2AP是本用例骰前KP估价',...extra};}
const pcMove=(to:number)=>({actorId:'pc:102',action:'move',to});
const npcWait={actorId:'npc:liang',action:'wait'};

test('chase rescue: return, grip and haul pay separate real actions without healing or teammate authorization',()=>{
  const f=rig();try{const hp=f.state.players[0].hp,facts=structuredClone(f.state.facts);
    act(f,[pcMove(3),carry(f)]);expect(f.state.chase!.participants.map(p=>p.position)).toEqual([3,3,2]);expect(f.state.chase!.rescues?.[0].holding).toBe(true);expect(f.state.chase!.order[f.state.chase!.index]).toBe('npc:liang');
    act(f,[npcWait]);expect(f.state.elapsedMinutes).toBe(.1);expect(f.state.medicalRound).toBe(1);
    act(f,[pcMove(4)]);expect(f.state.chase!.participants.map(p=>p.position)).toEqual([4,4,2]);expect(f.state.players[0].hp).toBe(hp);expect(f.state.players[0].conditions).toEqual(['昏迷']);expect(f.state.facts).toEqual(facts);
  }finally{f.db.close();}
});

test('chase rescue: movement can span rounds, and an unpaid haul cannot arrive or escape early',()=>{
  const f=rig(1);try{f.state.chase!.participants[1].position=3;act(f,[carry(f)]);act(f,[npcWait]);
    const first=act(f,[pcMove(4)]);expect(first.result.text).toContain('已付1/2');expect(f.state.chase!.participants.slice(0,2).map(p=>p.position)).toEqual([3,3]);expect(f.state.chase!.rescues![0].progress).toEqual({to:4,paid:1});
    act(f,[npcWait]);act(f,[pcMove(4)]);expect(f.state.chase!.participants.slice(0,2).map(p=>p.position)).toEqual([4,4]);expect(f.state.chase!.rescues![0].progress).toBeUndefined();expect(f.state.elapsedMinutes).toBe(.2);
  }finally{f.db.close();}
});

test('chase rescue: STR failure spends AP and freezes the profile before a later attempt',()=>{
  const f=rig();try{f.state.chase!.participants[1].position=3;let draws=0;const failed=act(f,[carry(f,{check:'strength'})],()=>{draws++;return 80;});
    expect(draws).toBe(1);expect(failed.result.text).toContain('未建立搬运');expect(f.state.chase!.participants[1].remaining).toBe(1);expect(f.state.chase!.rescues![0].holding).toBe(false);
    expect(()=>act(f,[carry(f)],()=>{draws++;return 1;})).toThrow('已固定');expect(draws).toBe(1);
    const success=act(f,[carry(f,{check:'strength'})],()=>{draws++;return 20;},'new-attempt');expect(success.result.text).toContain('D100=20/80');expect(draws).toBe(2);expect(f.state.chase!.rescues![0].holding).toBe(true);
  }finally{f.db.close();}
});

test('chase rescue: final paid arrival preserves both participants in the durable receipt outcome',()=>{
  const f=rig(1);try{f.state.chase!.participants.slice(0,2).forEach(p=>p.position=9);act(f,[carry(f)]);act(f,[npcWait]);
    act(f,[pcMove(10)]);expect(f.state.chase!.participants.slice(0,2).map(p=>[p.position,p.status])).toEqual([[9,'out'],[9,'active']]);act(f,[npcWait]);
    const ended=act(f,[pcMove(10)]);expect(f.state.chase).toBeNull();expect(ended.result.chaseOutcome?.participants.slice(0,2)).toEqual([{id:'pc:101',position:10,status:'escaped'},{id:'pc:102',position:10,status:'escaped'}]);expect(ended.result.text).toContain('未因此治疗或苏醒');expect(f.state.players[0].hp).toBe(0);
  }finally{f.db.close();}
});

test('chase rescue: position, consciousness, ownership, real restraint, source and physical limits reject before dice',()=>{
  const cases:Array<[string,(f:ReturnType<typeof rig>)=>void,Record<string,unknown>?,string?]>=[
    ['远处',()=>{},undefined,'所在位置'],['清醒',f=>{f.state.players[0].hp=5;f.state.players[0].conditions=[];},undefined,'物理失能'],
    ['咬住',f=>{f.state.bites=[{npcId:'liang',targetUserId:101,strength:80,damage:'1d4',attachedRound:1}];},undefined,'咬住'],
    ['车内',f=>{f.state.chase!.participants[0].passengerOf='npc:liang';},undefined,'载具'],
    ['上限',f=>{f.state.players[0].attributes.siz=181;},undefined,'物理上限'],
    ['来源',()=>{},{refs:['unknown']},'来源'],['成本',()=>{},{moveCost:0},'整数'],
  ];
  for(const [name,mutate,extra,error] of cases){const f=rig();try{if(name!=='远处')f.state.chase!.participants[1].position=3;mutate(f);let draws=0;
    expect(()=>act(f,[carry(f,extra)],()=>{draws++;return 1;}),name).toThrow(error);expect(draws,name).toBe(0);expect(f.state.chase!.rescues).toBeUndefined();
  }finally{f.db.close();}}
  const f=rig();try{expect(()=>act(f,[{...carry(f),actorId:'pc:101'}])).toThrow('其他PC');}finally{f.db.close();}
});

test('chase rescue: holding cannot duplicate bodies, attack for free or ignore obstacles; putting down costs an action',()=>{
  const f=rig(3);try{f.state.chase!.participants[1].position=3;act(f,[carry(f)]);const before=structuredClone(f.state.chase);
    expect(()=>act(f,[carry(f)])).toThrow('重复搬起');expect(()=>act(f,[{actorId:'pc:102',action:'attack',targetId:'npc:liang'}])).toThrow('先实际放下');
    f.pack.chases![0].obstacles.push({id:'gate',at:4,name:'关门',kind:'barrier',skills:['攀爬'],difficulty:'regular',damage:'0',hp:5,refs:[f.pack.sources[0].id]});f.state.chase!.barrierHp.gate=5;
    expect(()=>act(f,[pcMove(4)])).toThrow('搬运越障');expect(f.state.chase!.participants[1].remaining).toBe(before!.participants[1].remaining);
    act(f,[{actorId:'pc:102',action:'put_down',targetId:'pc:101'}]);expect(f.state.chase!.participants[1].remaining).toBe(1);expect(f.state.chase!.rescues![0].holding).toBe(false);expect(f.state.chase!.participants[0].position).toBe(3);expect(f.state.players[0].hp).toBe(0);
  }finally{f.db.close();}
});

test('chase rescue: medical deadlines continue through a haul and real incapacitation/recovery ends its authority',()=>{
  const f=rig();try{f.state.chase!.participants[1].position=3;f.state.players[0].conditions=['重伤','濒死'];f.state.players[0].wound={id:'w',atMinute:0,firstAidAttempted:false,firstAidSuccess:false,medicineSuccess:false,dyingAfterRound:1};
    act(f,[carry(f)]);act(f,[{actorId:'pc:102',action:'wait'},npcWait],()=>100);expect(f.state.medicalRound).toBe(1);expect(f.state.players[0].conditions).toContain('死亡');expect(f.state.chase!.rescues![0].holding).toBe(true);
    f.state.players[1].conditions=['昏迷'];syncRescues(f.state.chase!,f.state);expect(f.state.chase!.rescues![0].holding).toBe(false);expect(f.state.chase!.participants[0].position).toBe(3);
  }finally{f.db.close();}
  const g=rig();try{g.state.chase!.participants[1].position=3;act(g,[carry(g)]);g.state.players[0].hp=1;g.state.players[0].conditions=[];syncRescues(g.state.chase!,g.state);expect(g.state.chase!.rescues![0].holding).toBe(false);expect(g.state.chase!.participants[0].status).toBe('active');expect(g.state.chase!.participants[0].remaining).toBe(0);}finally{g.db.close();}
});

test('chase rescue: reverse crossings respect the same barrier and do not reverse an unapproved shortcut',()=>{
  const f=rig();try{const c=f.state.chase!,route=f.pack.chases![0];route.obstacles=[{id:'gate',at:4,name:'关门',kind:'barrier',skills:['攀爬'],difficulty:'regular',damage:'0',hp:5,refs:[f.pack.sources[0].id]}];c.barrierHp.gate=5;f.state.players[1].skills.攀爬=20;
    const failed=act(f,[{...pcMove(3),skill:'攀爬'}],(_min,max)=>max===100?80:1);expect(failed.result.text).toContain('仍被障碍阻挡');expect(f.state.chase!.participants[1].position).toBe(4);
    f.state.chase!.index=0;f.state.chase!.participants[1].remaining=2;f.state.chase!.barrierHp.gate=0;act(f,[pcMove(3)]);expect(f.state.chase!.participants[1].position).toBe(3);
    route.shortcuts=[{from:1,to:3,refs:[f.pack.sources[0].id]}];expect(()=>act(f,[pcMove(1)])).toThrow('捷径');
  }finally{f.db.close();}
});

test('chase rescue: fixed anonymous identities survive contact fights with the second pursuer',()=>{
  const f=rig();try{const second=structuredClone(f.pack.npcs[0]);second.id='second';second.name='未揭露的名字';f.pack.npcs.push(second);const c=f.state.chase!,npc=structuredClone(c.participants[2]);npc.id='npc:second';npc.position=4;c.participants.push(npc);c.order=['npc:second','pc:102','npc:liang'];c.index=0;
    const declared=act(f,[{actorId:'npc:second',action:'attack',targetId:'pc:102'}],noDice,'declare');expect(declared.result.text).toContain('对手2');expect(declared.result.text).not.toContain(second.name);
    const defended=makeRuleReceipt('chase_defend',{key:'d',defense:'dodge',weapon:'unarmed',reason:'玩家自己明确闪避'},f.state,input('defend','我躲开。','action',102),f.pack,()=>90);expect(defended.result.text).toContain('对手2');expect(defended.result.text).not.toContain('对手1 攻击');
  }finally{f.db.close();}
});
