import type {KeeperInput,KeeperPC,KeeperState,SourceBlock} from './types';

export const MELEE_PROFILES={
  'small-club':{label:'小型棍棒',damage:'1d6',impale:false},
  'large-club':{label:'大型棍棒',damage:'1d8',impale:false},
  'small-knife':{label:'小型刀',damage:'1d4',impale:true},
  'medium-knife':{label:'中型刀',damage:'1d4+2',impale:true},
  'large-knife':{label:'大型刀',damage:'1d8',impale:true},
} as const;
export type MeleeProfileId=keyof typeof MELEE_PROFILES;
export const MELEE_PROFILE_SOURCE:SourceBlock={id:'coc7-melee-profiles-v1',document:'规则事实：Chaosium官方近战武器类别（非模组原文，2026-11-07核对）',text:'来源：https://cthulhuwiki.chaosium.com/equipment/weapons.html 。这些类别均使用格斗（斗殴），每次为武器伤害加角色自己的DB：small-club小型棍棒1d6、large-club大型棍棒1d8、small-knife小型刀1d4、medium-knife中型刀1d4+2、large-knife大型刀1d8。刀类可穿刺，棍棒不穿刺。物件是否适合某类别必须按实际大小、材质、握持和用途裁定；类别表不凭名称赋予物品属性，不创造库存或免费拿取动作。'};

export function meleeProfile(id:string){if(!Object.hasOwn(MELEE_PROFILES,id))throw Error('未支持的近战类别，不能临时编造武器数值');return MELEE_PROFILES[id as MeleeProfileId];}
type ProfileOperation={userId:number;item:string;profileId:string;refs:string[];reason:string};
export function registerMeleeProfile(state:KeeperState,input:KeeperInput,op:ProfileOperation,sources:SourceBlock[]):void {
  const pc=state.players.find(p=>p.userId===op.userId);
  if(input.kind!=='action'||!pc||pc.userId!==input.actorId||pc.hp<=0||pc.conditions.some(c=>['死亡','昏迷','濒死','疯狂昏厥'].includes(c)))throw Error('武器资料只能登记当前能行动玩家自己的实际物品');
  if(pc.inventory.filter(name=>name===op.item).length!==1)throw Error('登记需要背包中唯一的实际物品，不能创造或猜测同名物件');
  const profile=meleeProfile(op.profileId),authority=sources.find(s=>s.document===MELEE_PROFILE_SOURCE.document&&s.text===MELEE_PROFILE_SOURCE.text);
  if(!authority||!op.refs.includes(authority.id))throw Error('武器登记须引用给定的近战类别规则来源');
  pc.weapons??=[];const existing=pc.weapons.find(w=>w.name===op.item);
  if(existing){
    if(existing.dropped)throw Error('已掉落武器须实际拾回，不能重新登记恢复持有');
    if(existing.itemProfile?.profileId!==op.profileId)throw Error('已有武器档案不能静默改写或按骰子更换类别');
    return;
  }
  if(pc.weapons.length>=30)throw Error('角色武器档案超过预算');
  pc.weapons.push({name:op.item,skill:'格斗',damage:profile.damage,firearm:false,impale:profile.impale,ammo:null,maxShots:1,malfunction:100,itemProfile:{profileId:op.profileId,refs:[...op.refs],reason:op.reason}});
}
export function ownsProfileItem(pc:KeeperPC,weapon:NonNullable<KeeperPC['weapons']>[number]):boolean {
  return !weapon.itemProfile||pc.inventory.filter(name=>name===weapon.name).length===1;
}
export function meleeProfileNote(op:ProfileOperation):string {const p=meleeProfile(op.profileId);return `${op.item}按${p.label}裁定：格斗（斗殴），伤害${p.damage}+DB${p.impale?'，可穿刺':''}。这项规则资料保留至实物或处境实际改变。`;}
