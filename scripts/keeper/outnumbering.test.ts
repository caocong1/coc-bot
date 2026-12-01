import {expect,test} from 'bun:test';
import {fixture,input} from './fixtures';
import {applyReceipt,makeRuleReceipt,type Random} from '../../src/keeper/rules';

const miss:Random=(_min,max)=>max===100?90:max;
function rig(attacks=2,dex=80){const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:20,dex,fighting:20,dodge:20,armor:0,damage:'1',damageBonus:'0',impale:false,attacks,build:0};for(const p of f.state.players){p.skills.格斗=10;p.skills.闪避=80;}return f;}
function call(f:ReturnType<typeof rig>,tool:string,args:Record<string,unknown>,id:string,actor=101,rng=miss){const r=makeRuleReceipt(tool,{key:'rule',reason:'按已固定来源与真实先攻检验多次防御',...args},f.state,input(id,'我按当前情境行动。','action',actor),f.pack,rng);applyReceipt(f.state,r);return r;}
function start(f:ReturnType<typeof rig>,players=[101,102]){return call(f,'combat_start',{npcIds:['liang'],players,readied:[]},'start');}

test('a second melee attack gains a real bonus die after defense, and only a full round resets the count',()=>{
  const f=rig();try{start(f);call(f,'combat_act',{action:'attack',targetId:'pc:101'},'a1');expect(f.state.combat!.pending!.bonus).toBe(0);call(f,'combat_defend',{defense:'dodge'},'d1');expect(f.state.combat!.defensesUsed?.['pc:101']).toBe(1);
    const declared=call(f,'combat_act',{action:'attack',targetId:'pc:101'},'a2');expect(declared.result.outnumberedBonus).toBe(1);expect(f.state.combat!.pending!.bonus).toBe(1);expect(f.state.combat!.defensesUsed?.['pc:101']).toBe(1);
    const ranges:number[][]=[];call(f,'combat_defend',{defense:'dodge'},'d2',101,(min,max)=>{ranges.push([min,max]);return miss(min,max);});expect(ranges).toEqual([[0,9],[0,9],[0,9],[1,100]]);expect(f.state.combat!.defensesUsed?.['pc:101']).toBe(2);
    call(f,'combat_act',{action:'wait'},'p1');expect(f.state.combat!.defensesUsed?.['pc:101']).toBe(2);call(f,'combat_act',{action:'wait'},'p2',102);expect(f.state.combat!.round).toBe(2);expect(f.state.combat!.defensesUsed).toEqual({});
  }finally{f.db.close();}
});

test('a multi-attack monster gets its actual defense allowance, while explicit source immunity prevents the bonus',()=>{
  for(const immune of [false,true]){const f=rig(2,40);try{const third=structuredClone(f.state.players[0]);third.userId=103;third.characterId='unit-third';third.name='第三人';third.attributes.dex=80;f.state.players.push(third);f.pack.npcs[0].combat!.outnumberedImmune=immune;start(f,[101,102,103]);const bonuses:number[]=[];
    for(const id of [103,101,102])bonuses.push(call(f,'combat_act',{action:'attack',targetId:'npc:liang',weapon:'unarmed',defense:'dodge'},`attack-${id}`,id).result.outnumberedBonus??0);
    expect(bonuses).toEqual(immune?[0,0,0]:[0,0,1]);expect(f.state.combat!.defensesUsed?.['npc:liang']).toBe(3);
  }finally{f.db.close();}}
});

test('PC and NPC gunfire do not receive or consume melee outnumbering allowance',()=>{
  const pc=rig(1,40);try{pc.state.players[0].weapons=[{name:'手枪',skill:'射击',damage:'1d6',firearm:true,impale:true,ammo:3,maxShots:1,malfunction:100}];pc.state.players[0].skills.射击=10;start(pc);pc.state.combat!.defensesUsed!['npc:liang']=5;const ranges:number[][]=[];
    const r=call(pc,'combat_act',{action:'attack',targetId:'npc:liang',weapon:'手枪',defense:'none'},'shoot',101,(min,max)=>{ranges.push([min,max]);return miss(min,max);});expect(r.result.outnumberedBonus).toBeUndefined();expect(ranges).toEqual([[1,100]]);expect(pc.state.combat!.defensesUsed!['npc:liang']).toBe(5);expect(pc.state.players[0].weapons![0].ammo).toBe(2);
  }finally{pc.db.close();}
  const npc=rig(1);try{Object.assign(npc.pack.npcs[0].combat!,{firearm:true,firearmSkill:20,ammo:2,maxShots:1});start(npc);npc.state.combat!.defensesUsed!['pc:101']=2;call(npc,'combat_act',{action:'attack',targetId:'pc:101'},'npc-shoot');expect(npc.state.combat!.pending!.bonus).toBe(0);expect(npc.state.combat!.pending!.firearm).toBe(true);call(npc,'combat_defend',{defense:'none'},'stand');expect(npc.state.combat!.defensesUsed!['pc:101']).toBe(2);}finally{npc.db.close();}
});

test('automatic bonus combines with actual hold/build penalties once and respects the two-dice cap',()=>{
  for(const held of [false,true]){const f=rig();try{start(f);const c=f.state.combat!;c.defensesUsed!['pc:102']=1;f.state.players[1].build=held?2:0;if(held)c.holds=[{holderId:'pc:102',targetId:'npc:liang'}];
    call(f,'combat_act',{action:held?'maneuver':'attack',...(held?{maneuver:{goal:'escape'}}:{}),targetId:'pc:102',bonus:held?-2:2},'bounded');expect(f.state.combat!.pending!.bonus).toBe(held?-2:2);expect(f.state.combat!.pending!.outnumbered).toBe(true);
  }finally{f.db.close();}}
});

test('a legacy encounter without the new counter retains its frozen dice contract',()=>{
  const f=rig();try{start(f);delete f.state.combat!.defensesUsed;call(f,'combat_act',{action:'attack',targetId:'pc:101'},'a1');call(f,'combat_defend',{defense:'dodge'},'d1');call(f,'combat_act',{action:'attack',targetId:'pc:101'},'a2');expect(f.state.combat!.pending!.bonus).toBe(0);expect(f.state.combat!.defensesUsed).toBeUndefined();}finally{f.db.close();}
});

test('chase contact fights share defense counts across temporary combat objects and reset on the real chase round',()=>{
  const f=rig();try{const refs=[f.pack.sources[0].id];f.pack.chases=[{id:'route',name:'道路',length:10,escapeAt:[],obstacles:[],refs}];f.pack.npcs[0].chase={mov:9,dex:80,con:70,build:0,skills:{}};f.state.players[0].mov=7;f.state.chase={routeId:'route',round:1,roundSeconds:6,order:['npc:liang','pc:101'],index:0,barrierHp:{},defensesUsed:{},participants:[{id:'npc:liang',side:'pursuer',mov:9,dex:80,position:2,actions:3,remaining:3,delay:0,attacks:0,status:'active'},{id:'pc:101',side:'fleeing',mov:7,dex:50,position:2,actions:1,remaining:1,delay:0,attacks:0,status:'active'}]};
    const attack={actorId:'npc:liang',action:'attack',targetId:'pc:101'};call(f,'chase_round',{actions:[attack]},'a1');expect(f.state.chase!.pendingCombat!.pending!.bonus).toBe(0);call(f,'chase_defend',{defense:'dodge'},'d1');expect(f.state.chase!.defensesUsed!['pc:101']).toBe(1);call(f,'chase_round',{actions:[attack]},'a2');expect(f.state.chase!.pendingCombat!.pending!.bonus).toBe(1);call(f,'chase_defend',{defense:'dodge'},'d2');expect(f.state.chase!.defensesUsed!['pc:101']).toBe(2);call(f,'chase_round',{actions:[{actorId:'npc:liang',action:'wait'}]},'npc-wait');call(f,'chase_round',{actions:[{actorId:'pc:101',action:'wait'}]},'pc-wait');expect(f.state.chase!.round).toBe(2);expect(f.state.chase!.defensesUsed).toEqual({});expect(f.state.elapsedMinutes).toBe(.1);expect(f.state.medicalRound).toBe(1);
  }finally{f.db.close();}
});
