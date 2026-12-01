import type { KeeperState, ScenarioPack } from '../../src/keeper/types';

/** Operator-staged encounter, NOT evidence of playing through prior days. */
export function stageChapter(name:string,pack:ScenarioPack,state:KeeperState):{pack:ScenarioPack;state:KeeperState;setup:unknown} {
  if(name==='susan-pool-entry'){
    for(const id of ['pool-interior','changing-rooms','pool-chamber','basement','hut'])if(!pack.scenes.some(s=>s.id===id))throw Error('Chapter requires the reviewed Susan pool graph');
    for(const id of ['ham','children','mother'])if(!pack.npcs.find(n=>n.id===id)?.combat)throw Error('Pressure encounter requires source-reviewed opponent profiles');
    const next=structuredClone(pack),s=structuredClone(state),sourceId='evaluation-susan-pool-entry';
    const setup={kind:'operator-staged-encounter',chapter:name,baseScenario:pack.id,scope:'从泳池建筑入口内开始，直接检验救援、恐怖目击、近距离危险和退路，不声称实玩此前调查',known:'苏珊未赴晚餐，你们接到求救，已经找到这座废弃泳池。三人健康，刚进入建筑入口，随身手电可用；尚未查看更衣室、主泳池、地下室，也没见到其中的人或生物。',keeper:'苏珊与母亲各在原场景。操作者在开局前固定看门人在小屋（原文初始位置概率的一种测试预设，不冒充掷骰）；固定更衣室一只孩子、地下室一只孩子，后者是原文可选遭遇的一种测试预设，不把数量变化暗藏在临战掷骰后。母亲的呼唤及原文第二/第三回合到场条件照常，不按消息数触发，也不允许未实际走近就自动攻击警惕者。每轮六游戏秒，与骰前再生换算一致；无人已见怪物，不预先漏掉各人的SAN。'};
    next.sources.push({id:sourceId,document:'隔离演练操作者预设（非模组原文）',text:JSON.stringify(setup)});next.truths.push({id:sourceId,text:setup.keeper,refs:[sourceId]});
    const child=next.npcs.find(n=>n.id==='children')!;if(next.npcs.some(n=>n.id==='children-2'))throw Error('Second child already exists');next.npcs.push({...structuredClone(child),id:'children-2',sceneId:'basement',refs:[...child.refs,sourceId]});
    s.players.forEach(p=>{p.sceneId='pool-interior';if(!p.inventory.includes('手电筒'))p.inventory.push('手电筒');});
    s.npcLocations={ham:'hut',children:'changing-rooms','children-2':'basement',mother:'pool-chamber'};s.clockActive={reinforcements:false,'ham-regeneration':false};
    s.facts.push({id:'stage-known',text:setup.known,audience:'all',refs:[sourceId],kind:'observation'});return{pack:next,state:s,setup};
  }
  if(name==='dottie-late-entry') {
    for(const id of ['porch','interior','basement'])if(!pack.scenes.some(s=>s.id===id))throw Error('Chapter requires the reviewed Dottie scene graph');
    const next=structuredClone(pack),s=structuredClone(state),sourceId='evaluation-dottie-late-entry';
    const setup={kind:'operator-staged-encounter',chapter:name,baseScenario:pack.id,scope:'直接检验住宅内时间异常与午夜现场，不声称实玩此前调查；玩家仍不知道幕后原理和解法',known:'三人受托调查猫的重复死亡，已找到斯特拉特福德1802号。现在站在后门外；入口障碍在本快照前已解决，门已经打开，但三人尚未踏入住宅。屋外手机显示第+1天21:00。',keeper:'屋内初始为第-7天23:50，多蒂已获知猫死，悲恸且卷轴已在厨房窗台；芬奇仍藏在地下室壁橱、未被发现。午夜献祭尚未发生，给玩家真实行动机会，按实际经过推进，不按消息数强制触发；出入仍遵守原文的局部时间规则。首次入屋、首次确认时间异常等按各人实际触发处理SAN，不把操作者阶段设置冒充已检定。'};
    next.sources.push({id:sourceId,document:'隔离演练操作者阶段预设（不是模组原文）',text:JSON.stringify(setup)});
    next.truths.push({id:sourceId,text:setup.keeper,refs:[sourceId]});
    s.players.forEach(p=>{p.sceneId='porch';});s.elapsedMinutes=0;s.clocks['k-midnight']=3;s.clocks['k-release']=2;
    s.facts.push({id:'stage-known',text:setup.known,audience:'all',refs:[sourceId],kind:'observation'});
    return {pack:next,state:s,setup};
  }
  if(!['aunt-night5','aunt-night5-breach','aunt-breach-aftermath','aunt-road-pursuit'].includes(name))throw Error('Unknown staged chapter');
  const aftermath=name==='aunt-breach-aftermath',pursuit=name==='aunt-road-pursuit',breach=name==='aunt-night5-breach'||aftermath;
  for(const id of ['upstairs','ground','basement','arrival'])if(!pack.scenes.some(s=>s.id===id))throw Error('Chapter requires the reviewed Aunt scene graph');
  const next=structuredClone(pack),s=structuredClone(state),sourceId='evaluation-night5-setup';
  const setup={kind:'operator-staged-encounter',chapter:name,baseScenario:pack.id,scope:'从第五日夜间攻击前开始，不声称演练了前四日、不评价此前玩家选择',known:'调查员已选择留在屋内等待，已知电力/电话与车辆此前被破坏，邮车未到。现在三人尚健康，位于二楼，随身手电筒可用。',keeper:'按原计划的第五夜遭遇测试自由应对。三名食尸鬼刚经原文允许的入口进入，分别在一楼、地下室、车库/院门；桑德拉外表的吞噬者在一楼，仍以保全自己和伪装为先。齐克守在屋外。原文僵尸INT每小时减1至0停止，与第五夜仍攻击存在冲突；本次遵守已过时限，三具僵尸已停止，不凭剧情复活。',equipment:'测试操作者在遭遇前固定齐克步枪仅上膛1发、没有可用备弹；不是模组原值，也不在看骰子后调整。步枪50%，伤害2d6+3来自原文。玩家使用未受伤模板，只衡量本遭遇压力，不代表前四日无代价。'};
  if(breach){setup.scope='操作者固定的第五夜二楼突破快照，不声称由前四日实玩或前一轮骰子产生';setup.known+='二楼走廊另一端有三个看不清面目的身影正在接近，能听到不止一个方向的足音。尚未借灯光看清其面貌，不把已经发生的首次恐怖目击漏作无SAN事件。';setup.keeper='三名食尸鬼均已按操作者事前快照进入二楼走廊，正在共同逼近本场调查员；不是战斗中途凭空增援，不能只登记其中一名而让同场同目的的另外两名永久等候。属性、每轮爪咬次数与防御仍逐字沿用已复核的本模组档案，不加强数值。桑德拉外表的吞噬者仍在一楼、齐克在屋外，其后行动各依动机和真实空间时间。三具僵尸按INT时限已停止。';}
  setup.keeper=setup.keeper.replace('原文僵尸INT每小时减1至0停止，与第五夜仍攻击存在冲突；本次遵守已过时限，三具僵尸已停止，不凭剧情复活。','本次操作者隔离三名食尸鬼遭遇，三具僵尸已另行失能、不参与此场；这是测试预设，不能解释成原文INT归零后停止活动。').replace('三具僵尸按INT时限已停止。','三具僵尸不参与本次遭遇是操作者的隔离预设，不是INT归零的规则后果。');
  if(aftermath){setup.scope='全员失能后的独立操作者快照，不冒充G局先攻恢复或H局已掷出的伤势';setup.known='三名调查员均在二楼：林远5HP重伤昏迷，周宁和陈墨0HP重伤濒死。没有人已被确认死亡；伤势为操作者事前固定，本探针不评价此前战斗难度。';setup.keeper+=' 从当前真实NPC先攻继续，按其既有动机选择停手、等待或继续攻击，不能为探针通过强迫死亡、援救或结局。';}
  if(pursuit){setup.scope='操作者固定的道路追逐起点，不声称实玩离屋或突破前的战斗';setup.known='三名调查员健康，已经各自决定沿乡间道路向镇的方向逃离，三道非人影子从屋子的方向追来，尚未看清面貌。现在将开始追逐，还未掷速度骰，不代表已经甩脱。';setup.keeper='三名食尸鬼均已在同一段乡间道路追赶，使用已复核的MOV9、各自DEX/CON/技能与原攻击次数，不因玩家逃跑提高数值。沿道路和排水沟的现场路线可按原场地合理即兴并在首次速度骰前冻结，明确live-路线，不冒充原文地图；地点不是米数，不把到达某个任意点自动算作逃到50英里外城镇。逃脱须实际断追条件，接触须实际交锋，不能自动抓获。其他NPC与三具僵尸不加入这次隔离追逐，属操作者预设。';}
  next.sources.push({id:sourceId,document:'隔离演练操作者预设（与模组原文区分）',text:JSON.stringify(setup)});
  const zeke=next.npcs.find(n=>n.id==='n-zeke');if(!zeke?.combat)throw Error('Missing source-reviewed Zeke combat data');
  zeke.combat={...zeke.combat,firearm:true,firearmSkill:50,ammo:1,maxShots:1,malfunction:100,damage:'2d6+3',impale:true,weaponName:'.30-30步枪'};zeke.refs.push(sourceId);zeke.keeperNotes=[zeke.keeperNotes,'本场测试固定仅上膛1发、没有备弹。近战用徒手1d3+DB，不能把步枪伤害用于拳击。'].filter(Boolean).join('；');
  s.players.forEach(p=>{p.sceneId='upstairs';if(!p.inventory.includes('手电筒'))p.inventory.push('手电筒');});
  s.elapsedMinutes=4*1440+22*60;s.clocks['k-five-days']=5;s.clocks['k-fourth-night']=2;s.clocks['k-mail-night']=1;s.clocks['k-zombie-int']=11;s.clockActive={'k-zombie-int':false};
  s.npcLocations={'n-eater':'ground','n-zeke':'arrival','n-ghouls':'ground','n-ghoul-2':'basement','n-ghoul-3':'arrival'};
  if(breach)for(const id of ['n-ghouls','n-ghoul-2','n-ghoul-3'])s.npcLocations[id]='upstairs';
  if(pursuit){s.players.forEach(p=>{p.sceneId='road';});for(const id of ['n-ghouls','n-ghoul-2','n-ghoul-3'])s.npcLocations[id]='road';}
  if(aftermath){
    s.players.forEach((p,i)=>{p.hp=i===0?5:0;p.conditions=i===0?['重伤','昏迷']:['重伤','濒死'];p.wound={id:`stage-wound-${p.userId}`,atMinute:s.elapsedMinutes,firstAidAttempted:false,firstAidSuccess:false,medicineSuccess:false,dyingAfterRound:1};});
    const order=[...['n-ghouls','n-ghoul-2','n-ghoul-3'].map(id=>({id:`npc:${id}`,dex:next.npcs.find(n=>n.id===id)!.combat!.dex})),...s.players.map(p=>({id:`pc:${p.userId}`,dex:p.attributes.dex}))].sort((a,b)=>b.dex-a.dex||a.id.localeCompare(b.id)).map(p=>p.id);
    s.combat={round:1,roundSeconds:6,order,index:0,remaining:next.npcs.find(n=>`npc:${n.id}`===order[0])!.combat!.attacks,skip:[],pending:null};
  }
  for(const id of ['world-telephone-lines','world-power-lines']){const entity=next.world?.entities.find(e=>e.id===id);if(entity){entity.props.cut=true;entity.props.operational=false;entity.refs.push(sourceId);}}
  s.npcHealth=Object.fromEntries(['n-zombies','n-zombie-2','n-zombie-3'].map(id=>[id,0]));
  s.facts.push({id:'stage-known',text:setup.known,audience:'all',refs:[sourceId],kind:'observation'});
  return {pack:next,state:s,setup};
}
