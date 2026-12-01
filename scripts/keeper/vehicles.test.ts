import { expect, test } from 'bun:test';
import { fixture, input } from './fixtures';
import { applyReceipt, makeRuleReceipt, type Random } from '../../src/keeper/rules';
import { validateScenario } from '../../src/keeper/scenario';

function rig() {
  const f=fixture();f.pack=structuredClone(f.pack);f.state.players[0].attributes.dex=70;f.state.players[0].skills['汽车驾驶']=60;f.state.players[1].attributes.dex=50;
  f.pack.npcs.push({id:'driver',name:'追车司机',sceneId:'hall',description:'追车司机',motive:'拦截',knowledge:[],refs:['radio-hall'],skills:{汽车驾驶:50},combat:{hp:25,dex:40,fighting:50,dodge:30,armor:0,damage:'1d3',damageBonus:'0',impale:false,attacks:1}});
  f.pack.vehicles=[{id:'car',name:'普通轿车',mov:14,build:5,armor:2,capacity:2,skill:'汽车驾驶',catastrophe:'fatal',refs:['radio-hall']},{id:'truck',name:'追击卡车',mov:15,build:6,armor:2,capacity:2,skill:'汽车驾驶',catastrophe:'fatal',refs:['radio-hall']}];
  f.pack.chases=[{id:'road',name:'测试道路',length:12,escapeAt:[12],refs:['radio-hall'],obstacles:[{id:'curve',at:3,name:'弯道',kind:'hazard',skills:['汽车驾驶'],difficulty:'regular',damage:'0',refs:['radio-hall']},{id:'gate',at:5,name:'可撞破的路障',kind:'barrier',skills:['汽车驾驶'],difficulty:'regular',damage:'0',hp:10,refs:['radio-hall']}]}];f.pack=validateScenario(f.pack).pack;
  const start=(rng:Random=()=>30)=>{const r=makeRuleReceipt('chase_start',{key:'start',routeId:'road',participants:[{id:'pc:101',side:'fleeing',vehicleId:'car'},{id:'pc:102',side:'fleeing',passengerOf:'pc:101'},{id:'npc:driver',side:'pursuer',vehicleId:'truck'}],reason:'测试初始两人已各自同意乘车离开，追车出现'},f.state,input('start'),f.pack,rng);applyReceipt(f.state,r);return r;};
  const act=(actions:unknown[],rng:Random=(min,max)=>max===100?30:max===9?3:min,actorId=101)=>{const r=makeRuleReceipt('chase_round',{key:'round',actions,reason:'按驾驶者已声明的方法推进'},f.state,input('round','','action',actorId),f.pack,rng);applyReceipt(f.state,r);return r;};return {...f,start,act};
}
test('vehicle speed uses driving, passengers share position but keep their own DEX action',()=>{
  const f=rig();try{f.state.players[0].attributes.con=1;let draws=0;f.start(()=>{draws++;return 30;});expect(draws).toBe(2);expect(f.state.chase!.participants.map(p=>[p.mov,p.position,p.actions])).toEqual([[14,2,1],[14,2,1],[15,0,2]]);expect(f.state.chase!.order).toEqual(['pc:101','pc:102','npc:driver']);}finally{f.db.close();}
});
test('high speed spends one action, applies penalties to every obstacle and moves actual passengers',()=>{
  const f=rig();try{f.start();let draws=0;f.act([{actorId:'pc:101',action:'move',speed:3}],(min,max)=>{draws++;return max===9?3:30;});expect(draws).toBe(6);expect(f.state.chase!.participants.slice(0,2).map(p=>p.position)).toEqual([5,5]);expect(f.state.chase!.order[f.state.chase!.index]).toBe('pc:102');expect(()=>f.act([{actorId:'pc:102',action:'move'}],()=>{throw Error('must validate first');},102)).toThrow('乘客');}finally{f.db.close();}
});
test('a collision damages vehicle build and each occupant, and damage survives ending/restarting the chase',()=>{
  const f=rig();try{f.pack.chases![0].obstacles[0].difficulty='hard';f.start();f.act([{actorId:'pc:101',action:'move'}],(min,max)=>max===100?80:max===6?4:max===3?3:min);expect(f.state.vehicleBuild?.car).toBe(1);expect(f.state.players.map(p=>p.hp)).toEqual([7,7]);expect(f.state.chase!.participants[0].delay).toBe(3);
    applyReceipt(f.state,makeRuleReceipt('chase_end',{key:'end',reason:'测试确已脱离接触'},f.state,input('end'),f.pack));f.start((min,max)=>max===9?3:30);expect(f.state.chase!.participants[0].vehicleBuild).toBe(1);
  }finally{f.db.close();}
});
test('ramming an unbroken barrier destroys the vehicle and can kill its occupants without a rescue',()=>{
  const f=rig();try{f.pack.chases![0].obstacles[1].hp=100;f.start();for(const p of f.state.chase!.participants.slice(0,2))p.position=4;f.act([{actorId:'pc:101',action:'break'}],min=>min);expect(f.state.vehicleBuild?.car).toBe(0);expect(f.state.players.every(p=>p.conditions.includes('死亡'))).toBe(true);expect(f.state.chase).toBeNull();expect(()=>f.start()).toThrow('失能');}finally{f.db.close();}
});
test('a destroyed barrier stays destroyed and body damage is converted per full ten points',()=>{
  const f=rig();try{f.start();for(const p of f.state.chase!.participants.slice(0,2))p.position=4;f.act([{actorId:'pc:101',action:'break'}],()=>3);expect(f.state.chase!.barrierHp.gate).toBe(0);expect(f.state.vehicleBuild?.car).toBe(5);expect(f.state.chase!.participants[0].position).toBe(5);expect(f.state.players[0].hp).toBe(11);}finally{f.db.close();}
});
test('NPC driving data and capacity are validated before any speed roll',()=>{
  const f=rig();try{delete f.pack.npcs.at(-1)!.skills;let draws=0;expect(()=>f.start(()=>{draws++;return 20;})).toThrow('驾驶技能');expect(draws).toBe(0);}finally{f.db.close();}
});
test('gunfire uses passenger armor and a wounded driver must keep control; no extra fake combat medical round',()=>{
  const f=rig();try{const n=f.pack.npcs.at(-1)!;Object.assign(n.combat!,{firearm:true,firearmSkill:80,ammo:2,maxShots:1,malfunction:100,damage:'8'});f.start();f.state.chase!.index=2;
    f.act([{actorId:'npc:driver',action:'attack',targetId:'pc:101',defense:'none'}]);expect(f.state.players[0].hp).toBe(11);
    const r=makeRuleReceipt('chase_defend',{key:'defend',defense:'none',reason:'玩家明确不扑掩体'},f.state,input('defend'),f.pack,(min,max)=>max===100?60:min);applyReceipt(f.state,r);
    expect(f.state.players[0].hp).toBe(4);expect(f.state.players[1].hp).toBe(10);expect(f.state.vehicleBuild?.car).toBe(4);expect(f.state.npcAmmo?.driver).toBe(1);expect(f.state.medicalRound??0).toBe(0);expect(r.result.text).toContain('失去载具控制');
  }finally{f.db.close();}
});
