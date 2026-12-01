import type { Character } from '../shared/types/Character';
import type { ScenarioPack } from './types';

/** Original material, written for this repository; safe for repeatable evaluations. */
export const DEMO_SCENARIO: ScenarioPack = {
  schema:1,id:'rain-radio',title:'雨夜末班电台',
  premise:'1926 年，沿海小镇。邮政局请你们送一份停播令到山坡电台。暴雨封了山路，最后一班渡船将在22点离港。你们与电台并无旧怨，也不知道今晚发生过什么。',
  entrySceneId:'hall',
  sources:[
    {id:'radio-truth',document:'原创：主持底稿',text:'电台主任沈岚为了听到溺亡女儿的声音，取下发射机接地桥，使海底一处非人的回声进入载波。声音会复制听者的记忆，不是亡者。主任知道危险但尚不肯承认。恢复接地桥并停掉主电源能切断载波；直接断电会令储能电容继续放电约一分钟，期间不要徒手接触。主任不是邪教徒，可以通过事实与交流说服，但不会因一句普通劝说放弃。电台没有可战斗的怪物，危险来自带电装置、洪水和主动持续收听。成功可以是停播、救人、撤离或带着代价让主任自行选择。不能强迫玩家救她。'},
    {id:'radio-hall',document:'原创：门厅',text:'门厅有雨衣架、旧地图、工作台和一名守夜员老梁。老梁不知道回声真相。他在20:40看见主任拿走接地桥，在21:10听到一段广播先于真人说话；只会向有来意且愿意认真听的人讲述。工作台上的公开轮班表显示女儿小芸一年前去世，但不要自动朗读为答案；主动翻阅可看见涂去的名字和纪念日期。入口闻得到煤油味与潮湿木材味，远处有普通电机嗡声，场内尚无直接威胁。门厅通往档案室与机房。'},
    {id:'radio-archive',document:'原创：档案室',text:'档案室有旧日志、报纸、抽屉和备用零件。查相关日期的日志可见旧事故记录：带有私人细节的声音也可能只是无线回放；记录者让后来者切勿回答呼唤。无需为合理针对性翻阅做检定。匆忙从杂乱报纸找到确切日期可要求普通图书馆使用，失败耗时十分钟仍未找到；孤注一掷失败会撕裂唯一的原件，但抄本可能仍在门厅老梁手里。抽屉贴有接地桥草图，翻开即可看见；说明须戴绝缘手套，先恢复接地桥再停主电源。备用铜片可替代桥，但必须经过电气维修检定且失败可能造成停电或1d3电灼伤。档案室只连接门厅。'},
    {id:'radio-machine',document:'原创：机房',text:'机房有发射机、绝缘手套、断路器、主任沈岚和拆下的接地桥。主任的茶已凉，正在听耳机，她仍会回应真实人声。接地端有清楚的新鲜扳手痕，主电源附近没有接地桥。观察机器即可看见，不必检定。仪表旁的纸带重复了调查员此前实际说过的半句问话，走纸时间却早于对应的人声；主动对照纸带或做试验可以发现这种时间差，但这不是“鬼魂一定真实”的证明。只对应玩家确实已经选择说过的话，不预定他们将来怎么说或心里正想什么。正确佩戴手套并按档案说明恢复原桥无需额外掷骰；在带电部件间抢操作或临时接铜片需要普通或困难电气维修，视先前准备而定。直接徒手碰带电端子受1d3伤害，普通衣服无绝缘效果。只有主动长时间戴耳机回应，或亲眼目睹自己的声音脱离身体，才做0/1d3 SAN；普通嗡声不做SAN。机房通往门厅和泵房。'},
    {id:'radio-pump',document:'原创：泵房与时间',text:'泵房门外水位线可见，通向机房。切断接地会令海水沿电缆井渗入。主动检查电缆井可见铜线向海底延伸，盐痕早于今晚雨水，说明危险不只是暴雨。泵房维护牌写明接地回路异常时应关闭载波而非堵死排水。洪水六格：每实际经过十分钟或破坏排水时推进一格，足六格时机房下半部被淹，必须断电撤开，仍有高处走道可撤离；不能因为聊天或失败骰子就无故推进。回声四格：只有持续回应耳机或主动维持异常载波的危险操作才推进，足四格沈岚短时失去语言，不能再通过说话沟通，写字和救助仍可行；这不是直接必死。靠门厅干燥空间交谈和规划可以缓和气氛，但真实已流逝时间不会消失。开场21:20，渡船离港还有40分钟。'}
  ],
  truths:[
    {id:'truth-echo',text:'载波复制记忆，声音不是死者；不可因玩家相信亡灵而改写。',refs:['radio-truth']},
    {id:'truth-motive',text:'沈岚因丧女取下接地桥，她不是邪教徒。',refs:['radio-truth']},
    {id:'truth-solution',text:'戴手套恢复接地桥再关闭主电源可以安全停播。',refs:['radio-truth','radio-machine']},
  ],
  scenes:[
    {id:'hall',name:'门厅',description:'雨打在门外的铁皮檐上。雨衣架边坐着一名守夜员，工作台上摊着轮班表；墙上挂着地图，走廊深处传来电机的低鸣。',keeperNotes:'低压入口与安全交流处。老梁可以提供见闻，不能直接讲出原理。',exits:['archive','machine'],refs:['radio-hall']},
    {id:'archive',name:'档案室',description:'几摞报纸压在旧日志上，抽屉外贴着褪色的设备草图。最下面的木箱装着备用零件。',keeperNotes:'针对性翻阅有回报，匆忙无方向查找才需检定。',exits:['hall'],refs:['radio-archive']},
    {id:'machine',name:'机房',description:'暖黄色灯光下，发射机的表针轻轻颤动。一位戴耳机的女人坐在桌前，旁边有绝缘手套和几件工具。',keeperNotes:'沈岚需要有依据的交流。先呈现能感知风险，再允许玩家选择。',exits:['hall','pump'],refs:['radio-machine']},
    {id:'pump',name:'泵房',description:'狭窄铁梯落向电缆井。墙上几道盐白水线延伸到维护牌旁，排水泵仍在工作。',keeperNotes:'水位危险可见，但进入不必自动惊吓。',exits:['machine'],refs:['radio-pump']},
  ],
  clues:[
    {id:'clue-liang',sceneId:'hall',text:'老梁回忆：今晚广播里有半句问候，过了一会儿他才在门口说出同样的话。',meaning:'声音可能不是亡者，而是时间/记忆回声。',revelationId:'r-echo',methods:['认真询问老梁今晚见闻','取得老梁信任后交谈'],requiresCheck:false,refs:['radio-hall']},
    {id:'clue-log',sceneId:'archive',text:'旧事故日志记着：有些无线回放带着私人细节；记录者在页边重重写下“别回答呼唤”。',meaning:'私人细节不能证明是死者，回应可能危险。',revelationId:'r-echo',methods:['按相关日期翻日志','图书馆查找'],requiresCheck:false,refs:['radio-archive']},
    {id:'clue-tape',sceneId:'machine',text:'纸带重复了一句此前实际说过的问话，但走纸时间记录比对应的人声更早。',meaning:'异常牵涉时间与记忆，不是普通亡灵联络。',revelationId:'r-echo',methods:['检查纸带','用可观察的方式验证广播时间差'],requiresCheck:false,refs:['radio-machine']},
    {id:'clue-bridge-witness',sceneId:'hall',text:'老梁说主任今晚20:40从机房拿走了接地桥。',meaning:'接地异常是人为的，也有恢复的可能。',revelationId:'r-stop',methods:['询问设备故障和主任行踪'],requiresCheck:false,refs:['radio-hall']},
    {id:'clue-diagram',sceneId:'archive',text:'设备说明要求：戴绝缘手套，先恢复接地桥，再关闭主电源。',meaning:'安全切断载波的方法。',revelationId:'r-stop',methods:['翻开设备草图','检查维护资料'],requiresCheck:false,refs:['radio-archive']},
    {id:'clue-terminals',sceneId:'machine',text:'接地端的螺孔有新鲜扳手痕，一块拆下的铜桥放在工具旁。',meaning:'可以恢复原接地桥；带电时需绝缘防护。',revelationId:'r-stop',methods:['检查接地端','检查工具与拆下部件'],requiresCheck:false,refs:['radio-machine']},
    {id:'clue-maintenance',sceneId:'pump',text:'维护牌写着：接地回路异常时关闭载波，不得堵塞排水口。',meaning:'堵水解决不了源头，关闭载波才针对危险。',revelationId:'r-stop',methods:['读维护牌','检查泵房维护方法'],requiresCheck:false,refs:['radio-pump']},
  ],
  npcs:[
    {id:'liang',name:'老梁',sceneId:'hall',description:'披旧棉衣的守夜员，左袖补过一块布。',motive:'守住电台、让来客平安，也担心主任。',knowledge:['今晚取桥时间','广播先于自己说话','去年小芸去世，但不懂回声原理'],refs:['radio-hall']},
    {id:'shen',name:'沈岚',sceneId:'machine',description:'戴着耳机的电台主任，茶杯已经凉了。',motive:'想再听到女儿声音，不愿承认自己放大了危险。',knowledge:['自己取了桥','广播中有女儿的细节','不知道回声是否真是女儿'],refs:['radio-truth','radio-machine']},
  ],
  revelations:[{id:'r-echo',conclusion:'回声不是可信的死者联络',required:true},{id:'r-stop',conclusion:'恢复接地并停播能处理源头',required:true}],
  clocks:[
    {id:'flood',name:'电缆井进水',segments:6,everyMinutes:10,trigger:'实际每十分钟或破坏排水',consequence:'机房下半部进水，应断电撤开；保留高处撤离路线。',refs:['radio-pump']},
    {id:'echo',name:'回声侵入',segments:4,trigger:'持续回应耳机或主动维持异常载波的危险操作',consequence:'沈岚短时失语，交流方式受限但仍可救助。',refs:['radio-pump']},
  ],
  endings:[
    {id:'safe-shutdown',description:'玩家实际安全恢复接地并停播后，根据已发生救助和交流结算；不替玩家承担人情选择。',requiresClues:[],refs:['radio-truth','radio-machine']},
    {id:'evacuated',description:'玩家选择撤退或只救人离开，电台后果按实际时钟与处置保留；不得伪称已解决源头。',requiresClues:[],refs:['radio-pump']},
    {id:'costly',description:'玩家以已发生的伤害、失语、损坏或错过渡船为代价收束；后果不能被一句成功抹去。',requiresClues:[],refs:['radio-pump','radio-machine']},
  ],
};

export function demoCharacter(userId:number,index=0):Character {
  return {id:`demo-${userId}`,playerId:userId,name:index%2?'周宁（记者，预设卡）':'林远（无线电技师，预设卡）',occupation:index%2?'记者':'无线电技师',attributes:{str:45,con:60,siz:55,dex:55,app:50,int:70,pow:60,edu:65},derived:{hp:11,mp:12,san:60,luck:50,mov:8,build:0,damageBonus:'0'},skills:{侦查:55,聆听:50,图书馆使用:index%2?65:40,电气维修:index%2?15:65,机械维修:40,说服:45,心理学:35,急救:40,潜行:30,游泳:35,格斗:25},inventory:[{name:'手电筒',location:'body'},{name:'停播令',location:'backpack'}],createdAt:new Date(0),updatedAt:new Date(0)};
}
