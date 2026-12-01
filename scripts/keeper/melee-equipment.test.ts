import {expect,test} from 'bun:test';
import {fixture,input,proposal,ScriptAI} from './fixtures';
import {KeeperHarness} from '../../src/keeper/harness';
import {MELEE_PROFILE_SOURCE,registerMeleeProfile} from '../../src/keeper/melee-equipment';
import {makeRuleReceipt} from '../../src/keeper/rules';
import {reduceTurn} from '../../src/keeper/reducer';
import {seedWorld} from '../../src/keeper/world/kernel';

function rig(){
  const f=fixture();f.pack=structuredClone(f.pack);f.pack.npcs[0].combat={hp:20,dex:40,fighting:20,dodge:20,armor:0,damage:'1',damageBonus:'0',impale:false,attacks:1};
  f.state.players[0].inventory=['手电筒'];f.state.players[0].weapons=[];f.state.players[0].skills.格斗=80;f.state.players[0].damageBonus='0';
  f.state.combat={round:1,order:['pc:101','npc:liang'],index:0,remaining:1,skip:[],pending:null};f.state.scenarioId=f.store.putPack(f.pack);f.state.world=seedWorld(f.state,f.pack);f.store.create(f.state);return f;
}
const profile=()=>({type:'weapon_profile' as const,userId:101,item:'手电筒',profileId:'small-club',refs:[MELEE_PROFILE_SOURCE.id],reason:'已握在手里的坚实手电筒作为短打击物，裁定前按小型棍棒固定'});
const plan=(ref:string)=>({preparations:[{...profile(),refs:[ref]}],rule:{tool:'combat_act',args:{key:'rule',action:'attack',targetId:'npc:liang',weapon:'手电筒',defense:'dodge',reason:'使用实际手电筒打击，不替换成徒手'}},branches:{default:{proposal:proposal(),draft:{publicText:'你握住手电筒，朝面前的人挥砸；对方侧身躲闪。',privateTexts:[]}}}});

test('an approved carried item gets its real profile before dice, keeps ownership and replays without redefinition or reroll',async()=>{
  const f=rig(),beforeEntities=Object.keys(f.state.world!.entities).length;let draws=0;
  const ai=new ScriptAI((s,p)=>s.includes('独立 CoC 回合事务')?{approved:true,issues:[]}:plan(p.ruleSources.find((r:any)=>r.document===MELEE_PROFILE_SOURCE.document).id));
  const h=new KeeperHarness(ai,f.store,{model:'author',reviewModel:'review',protocol:'transaction',rng:(min,max)=>{draws++;return max===100?20:max;}}),turn=f.store.newTurn(f.state,input('flashlight','我用手中已拿着的坚实手电筒砸向他。'));
  try{const r=await h.run(f.state,f.pack,turn);expect(r.state.npcHealth?.liang).toBe(14);expect(r.state.players[0].weapons).toHaveLength(1);expect(r.state.players[0].weapons![0].damage).toBe('1d6');expect(r.state.players[0].weapons![0].itemProfile?.profileId).toBe('small-club');expect(r.state.players[0].inventory).toEqual(['手电筒']);expect(Object.keys(r.state.world!.entities)).toHaveLength(beforeEntities);expect(r.draft.publicText).toContain('对手受到 6');expect(r.draft.privateTexts.find(p=>p.userId===101)?.text).toContain('小型棍棒');const count=draws;
    const again=await h.run(f.state,f.pack,turn);expect(draws).toBe(count);expect(ai.calls).toHaveLength(2);expect(again.state).toEqual(r.state);f.store.commit(turn,r.state,r.draft,r.audit);expect(f.store.state(f.state.id)!.players[0].weapons![0].damage).toBe('1d6');
  }finally{f.db.close();}
});

test('independent rejection cannot commit a weapon classification or spend real dice',async()=>{
  const f=rig();let draws=0;const ai=new ScriptAI((s,p)=>s.includes('独立 CoC 回合事务')?{approved:false,issues:['物件材质尚不足以支持该类别，需先澄清']} :plan(p.ruleSources.find((r:any)=>r.document===MELEE_PROFILE_SOURCE.document).id));
  try{const turn=f.store.newTurn(f.state,input('reject-item','我拿手电筒砸它。')),h=new KeeperHarness(ai,f.store,{model:'a',reviewModel:'r',protocol:'transaction',rng:()=>{draws++;return 1;}});await expect(h.run(f.state,f.pack,turn)).rejects.toThrow('未掷骰');expect(draws).toBe(0);expect(f.store.receipts(turn.id)).toHaveLength(0);expect(f.store.state(f.state.id)!.players[0].weapons).toEqual([]);}finally{f.db.close();}
});

test('weapon registration rejects another owner, nonexistent or ambiguous objects, unknown categories and false authority',()=>{
  for(const kind of ['other-owner','missing','ambiguous','category','source','incapacitated']){const f=rig();try{const op=profile(),sources=[MELEE_PROFILE_SOURCE];if(kind==='other-owner')op.userId=102;if(kind==='missing')op.item='不存在的砍刀';if(kind==='ambiguous')f.state.players[0].inventory.push('手电筒');if(kind==='category')op.profileId='__proto__';if(kind==='source')sources[0]={...MELEE_PROFILE_SOURCE,text:'无依据的武器数字'};if(kind==='incapacitated')f.state.players[0].conditions=['昏迷'];expect(()=>registerMeleeProfile(f.state,input(),op,sources)).toThrow();expect(f.state.players.every(p=>!p.weapons?.some(w=>w.itemProfile))).toBe(true);}finally{f.db.close();}}
});

test('fixed profiles cannot reset a dropped weapon, change damage class or survive transfer of the real item',()=>{
  const f=rig();try{const op=profile(),p=f.state.players[0];registerMeleeProfile(f.state,input(),op,[MELEE_PROFILE_SOURCE]);registerMeleeProfile(f.state,input(),op,[MELEE_PROFILE_SOURCE]);expect(p.weapons).toHaveLength(1);p.weapons![0].dropped=true;expect(()=>registerMeleeProfile(f.state,input(),op,[MELEE_PROFILE_SOURCE])).toThrow('拾回');p.weapons![0].dropped=false;expect(()=>registerMeleeProfile(f.state,input(),{...op,profileId:'large-club'},[MELEE_PROFILE_SOURCE])).toThrow('不能静默改写');p.inventory=[];let draws=0;
    expect(()=>makeRuleReceipt('combat_act',{key:'rule',action:'attack',targetId:'npc:liang',weapon:'手电筒',defense:'dodge',reason:'不能凭旧档案使用已交给别人的实物'},f.state,input(),f.pack,()=>{draws++;return 1;})).toThrow('实际物品');expect(draws).toBe(0);
  }finally{f.db.close();}
});

test('a post-roll proposal cannot register the weapon after seeing a result',()=>{
  const f=rig();try{const receipt=makeRuleReceipt('combat_task',{key:'rule',skill:'侦查',difficulty:'regular',purpose:'先查看现场',reason:'先已结算一个实际行动'},f.state,input(),f.pack,()=>20);const p=proposal([profile()],[receipt.id]),pack={...f.pack,sources:[...f.pack.sources,MELEE_PROFILE_SOURCE]};expect(()=>reduceTurn(f.state,pack,input(),p,[receipt])).toThrow('结算前冻结');expect(f.state.players[0].weapons).toEqual([]);}finally{f.db.close();}
});
