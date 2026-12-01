import {expect,test} from 'bun:test';
import {fixture,input} from './fixtures';
import {applyReceipt,makeRuleReceipt,type Random} from '../../src/keeper/rules';
import {executeTurnPlan,parseTurnPlan,transactionRuleTools} from '../../src/keeper/transaction';
import {seedWorld} from '../../src/keeper/world/kernel';

function rig(){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.chases=[{id:'road',name:'急救路段',length:10,escapeAt:[],obstacles:[],refs:[f.pack.sources[0].id]}];
  const [patient,medic]=f.state.players;patient.hp=0;patient.conditions=['重伤','昏迷','濒死'];patient.wound={id:'wound',atMinute:0,firstAidAttempted:false,firstAidSuccess:false,medicineSuccess:false,dyingAfterRound:1};medic.skills.急救=50;medic.luck=50;
  f.pack.npcs[0].chase={mov:9,dex:80,con:70,build:0,skills:{}};f.pack.npcs[0].combat={hp:20,dex:80,fighting:20,dodge:20,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:1};
  f.state.chase={routeId:'road',round:1,roundSeconds:6,order:['npc:liang','pc:101','pc:102'],index:2,barrierHp:{},defensesUsed:{},participants:[
    {id:'pc:101',side:'fleeing',mov:7,dex:50,position:3,actions:1,remaining:0,delay:0,attacks:0,status:'out'},
    {id:'pc:102',side:'fleeing',mov:8,dex:45,position:3,actions:2,remaining:1,delay:0,attacks:0,status:'active'},
    {id:'npc:liang',side:'pursuer',mov:9,dex:80,position:3,actions:3,remaining:0,delay:0,attacks:1,status:'active'},
  ]};return f;
}
const treat=(f:ReturnType<typeof rig>,rng:Random)=>makeRuleReceipt('medical_treat',{key:'rule',targetId:101,method:'first_aid',reason:'本人停在同位置按压伤口止血'},f.state,input('aid','我按住他的伤口。','action',102),f.pack,rng);

test('chase first aid: healing precedes the real round-end dying check and restores future initiative without bonus AP',()=>{
  const f=rig();try{let draws=0;const r=treat(f,()=>{draws++;return 10;});expect(r.result.after?.tool).toBe('chase_cost');applyReceipt(f.state,r);
    expect(draws).toBe(1);expect(f.state.players[0].hp).toBe(1);expect(f.state.players[0].conditions).toEqual(['重伤']);expect(f.state.players[0].wound?.stabilizedUntil).toBe(60);expect(f.state.elapsedMinutes).toBe(.1);expect(f.state.medicalRound).toBe(1);expect(f.state.chase!.round).toBe(2);expect(f.state.chase!.order[f.state.chase!.index]).toBe('npc:liang');expect(f.state.chase!.participants[0].status).toBe('active');expect(f.state.chase!.participants[0].remaining).toBe(1);
    expect(f.state.ruleSequence).toBe(1);expect(()=>treat(f,()=>{throw Error('no reroll');})).toThrow('已成功');
  }finally{f.db.close();}
});

test('chase first aid: a mid-round recovery has no immediate extra action or phantom carrying authority',()=>{
  const f=rig();try{const third=structuredClone(f.state.players[1]);third.userId=103;third.characterId='third';third.name='第三人';f.state.players.push(third);f.state.chase!.order.push('pc:103');f.state.chase!.participants.push({...f.state.chase!.participants[1],id:'pc:103',remaining:1});
    f.state.chase!.rescues=[{carrierId:'pc:103',targetId:'pc:101',moveCost:2,check:'none',refs:[f.pack.sources[0].id],reason:'已有真实搬运',holding:true}];
    applyReceipt(f.state,treat(f,()=>10));expect(f.state.elapsedMinutes).toBe(0);expect(f.state.chase!.participants[0].remaining).toBe(0);expect(f.state.chase!.participants[1].remaining).toBe(0);expect(f.state.chase!.rescues![0].holding).toBe(false);expect(f.state.chase!.order[f.state.chase!.index]).toBe('pc:103');
  }finally{f.db.close();}
});

test('chase first aid: failure reserves action for accept/luck and blocks movement, ending and extra aid',()=>{
  for(const choice of ['accept','luck'] as const){const f=rig();try{let draws=0;applyReceipt(f.state,treat(f,()=>{draws++;return 70;}));expect(f.state.offers['102']?.treatment?.targetId).toBe(101);expect(f.state.chase!.participants[1].remaining).toBe(1);expect(f.state.elapsedMinutes).toBe(0);
    const noDice:Random=()=>{throw Error('forbidden new die');};for(const tool of ['chase_end','chase_round'])expect(()=>makeRuleReceipt(tool,{key:'other',...(tool==='chase_round'?{actions:[{actorId:'pc:102',action:'wait'}]}:{}),reason:'试图跳过费用'},f.state,input('other','','action',102),f.pack,noDice)).toThrow('先结算本次治疗');
    expect(()=>treat(f,noDice)).toThrow('待定');expect(()=>makeRuleReceipt('resolve_failure',{key:'push',choice:'push',method:'继续按压'},f.state,input('push','继续按压','push',102),f.pack,noDice)).toThrow('追加孤注');
    const r=makeRuleReceipt('resolve_failure',{key:'choice',choice,...(choice==='luck'?{points:20}:{})},f.state,input('choice',choice==='luck'?'20':'我接受失败',choice,102),f.pack,()=>{draws++;return 100;});applyReceipt(f.state,r);
    expect(f.state.offers['102']).toBeUndefined();expect(f.state.medicalRound).toBe(1);expect(f.state.elapsedMinutes).toBe(.1);expect(f.state.players[0].hp).toBe(choice==='luck'?1:0);expect(f.state.players[0].conditions.includes('死亡')).toBe(choice==='accept');expect(draws).toBe(choice==='luck'?1:2);expect(f.state.players[1].luck).toBe(choice==='luck'?30:50);
  }finally{f.db.close();}}
});

test('chase first aid: same position, own turn, hands and actual foot access are enforced before a roll',()=>{
  for(const mode of ['far','turn','vehicle','held','pending','dead']){const f=rig();try{const c=f.state.chase!;if(mode==='far')c.participants[0].position=2;if(mode==='turn')c.index=0;if(mode==='vehicle')c.participants[0].passengerOf='pc:102';if(mode==='held')c.rescues=[{carrierId:'pc:102',targetId:'pc:101',moveCost:2,check:'none',refs:[f.pack.sources[0].id],reason:'双手正搬运',holding:true}];if(mode==='pending')c.pendingCombat={round:1,order:['npc:liang','pc:102'],index:0,remaining:1,skip:[],pending:{attackerId:'npc:liang',targetUserId:102,bonus:0,declaredInTurn:'old'}};if(mode==='dead')f.state.players[0].conditions.push('死亡');let draws=0;
    expect(()=>treat(f,()=>{draws++;return 10;}),mode).toThrow();expect(draws,mode).toBe(0);
  }finally{f.db.close();}}
});

test('chase first aid: restored failure contract is exposed but host-only cost cannot be invoked as an author tool',()=>{
  const f=rig();try{applyReceipt(f.state,treat(f,()=>70));const tools=transactionRuleTools({resolve_failure:'resolve',medical_treat:'aid',chase_round:'chase'},f.state,input('choice','20','luck',102));expect(tools.resolve_failure).toBe('resolve');expect(tools.medical_treat).toBe('aid');
    expect(()=>makeRuleReceipt('chase_cost',{key:'free',reason:'伪造免费行动'},f.state,input('free','','action',102),f.pack,()=>10)).toThrow('未知');
  }finally{f.db.close();}
});

function aidPlan(f:ReturnType<typeof rig>,changes:unknown[]){
  const branch={proposal:{beat:{kind:'pressure',tension:4,reason:'现场急救并未抹去追兵',spotlight:[102]},operations:[],usedReceiptIds:[],continuity:'放物是先行实际准备，急救按真实结果等待合法选择'},draft:{publicText:'',privateTexts:[]}};
  return parseTurnPlan({preparations:[{type:'world',changes}],rule:{tool:'medical_treat',args:{key:'rule',targetId:101,method:'first_aid',reason:'先放下手电，再双手压迫止血'}},branches:{success:structuredClone(branch),failure:structuredClone(branch)}},f.state,input('aid','我先放下手电再止血。','action',102),{medical_treat:'治疗合同'});
}
test('chase first aid: declared item placement happens before either result and failure exposes only legal choices',()=>{
  const f=rig();try{f.state.world=seedWorld(f.state,f.pack);const item=f.state.players[1].inventory[0],id='inventory:102:0',plan=aidPlan(f,[{kind:'transfer',objectId:id,fromId:'pc:102',toId:'place:hall',refs:[],reason:'依本人声明放在身旁腾手'}]);let draws=0;
    const result=executeTurnPlan(plan,f.state,f.pack,input('aid','我先放下手电再止血。','action',102),()=>{draws++;return 70;});
    expect(draws).toBe(1);expect(result.branch).toBe('failure');expect(result.state.world!.entities[id].locationId).toBe('place:hall');expect(result.state.players[1].inventory).not.toContain(item);expect(f.state.players[1].inventory).toContain(item);expect(result.state.players[0].hp).toBe(0);expect(result.state.elapsedMinutes).toBe(0);expect(result.draft.publicText).toContain('.trpg accept');expect(result.draft.publicText).toContain('.trpg luck');expect(result.draft.publicText).not.toContain('.trpg push');expect(result.state.world!.pendingEvents.some(e=>e.kind==='transfer')).toBe(true);
  }finally{f.db.close();}
});

test('pre-dice placement cannot change environment, take an item, drop remotely or move another PC property',()=>{
  const bad=[{kind:'set',entityId:'inventory:102:0',key:'lit',expected:{known:false},value:true,refs:[],reason:'不允许借准备改环境'},
    {kind:'transfer',objectId:'inventory:102:0',fromId:'pc:102',toId:'place:archive',refs:[],reason:'不能放到远处'},
    {kind:'transfer',objectId:'inventory:101:0',fromId:'pc:101',toId:'place:hall',refs:[],reason:'不能放他人物品'},
    {kind:'transfer',objectId:'inventory:102:0',fromId:'place:hall',toId:'pc:102',refs:[],reason:'不是免费取物'}];
  for(const change of bad){const f=rig();try{f.state.world=seedWorld(f.state,f.pack);let draws=0;expect(()=>executeTurnPlan(aidPlan(f,[change]),f.state,f.pack,input('aid','','action',102),()=>{draws++;return 10;})).toThrow();expect(draws).toBe(0);expect(f.state.world.entities['inventory:102:0'].locationId).toBe('pc:102');}finally{f.db.close();}}
});
