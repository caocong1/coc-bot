import {createHash} from 'crypto';
import {existsSync,readFileSync,realpathSync,statSync} from 'fs';
import {isAbsolute,relative,resolve} from 'path';
import type {SourceBlock} from './types';

export interface RuleEvidenceDefinition {id:string;rawFile:string;sha256:string;start:string;end:string;document:string;textSha256?:string}
/** Audited imported text; no copyrighted rulebook text is bundled in the repo. */
export const ZERO_HP_EVIDENCE:RuleEvidenceDefinition={
  id:'rule-coc7-zero-hp-c5c8b2dbdd897bd0',rawFile:'version1810-f7df57d84b4a.txt',
  sha256:'c5c8b2dbdd897bd03929f04cdb312dd27655441162b5fba0f2fdfd18f1e5ca30',
  start:'耐久值归零效果\nZero Hit Points: The Effects',end:'急救\nFirst Aid',
  document:'已导入CoC7守秘人规则书 Version1810，第98页（扫描页106），耐久值归零效果；固定原件SHA-256 c5c8b2dbdd897bd0',
};
export const IMPROVISED_WEAPON_EVIDENCE:RuleEvidenceDefinition={
  id:'rule-coc7-improvised-c5c8b2dbdd897bd0',rawFile:ZERO_HP_EVIDENCE.rawFile,sha256:ZERO_HP_EVIDENCE.sha256,
  start:'守秘人判断皮箱的伤害骰等同于小型棍棒',end:'第二轮：',
  document:'已导入CoC7守秘人规则书 Version1810，第88页（扫描页96），皮箱类比小型棍棒；固定原件SHA-256 c5c8b2dbdd897bd0',
};
export const OUTNUMBERED_EVIDENCE:RuleEvidenceDefinition={
  id:'rule-coc7-outnumbered-c5c8b2dbdd897bd0',rawFile:ZERO_HP_EVIDENCE.rawFile,sha256:ZERO_HP_EVIDENCE.sha256,
  start:'寡不敌众\nOutnumbered',end:'射击与投掷武器\nRanged and Thrown Weapons',
  document:'已导入CoC7守秘人规则书 Version1810，第六章寡不敌众，多次防御与怪物例外；固定原件SHA-256 c5c8b2dbdd897bd0',
};
export const BODY_CARRY_EVIDENCE:RuleEvidenceDefinition={
  id:'rule-coc7-body-carry-c5c8b2dbdd897bd0',rawFile:ZERO_HP_EVIDENCE.rawFile,sha256:ZERO_HP_EVIDENCE.sha256,
  start:'搬运尸体：守秘人应当用尸体的体型',end:'在公共图书馆中运用图书馆使用技能：',
  document:'已导入CoC7守秘人规则书 Version1810，第67页（扫描页75），搬运、合作与SIZ；固定原件SHA-256 c5c8b2dbdd897bd0',
};
export const HUMAN_LIMITS_EVIDENCE:RuleEvidenceDefinition={
  id:'rule-coc7-human-limits-c5c8b2dbdd897bd0',rawFile:ZERO_HP_EVIDENCE.rawFile,sha256:ZERO_HP_EVIDENCE.sha256,
  start:'人类极限\n调查员仅仅是人类',end:'5.5 大失败与大成功',
  document:'已导入CoC7守秘人规则书 Version1810，第67–68页（扫描页75–76），人类极限与多人属性合作；固定原件SHA-256 c5c8b2dbdd897bd0',
};
export const FIRST_AID_EVIDENCE:RuleEvidenceDefinition={
  id:'rule-coc7-first-aid-c5c8b2dbdd897bd0',rawFile:ZERO_HP_EVIDENCE.rawFile,sha256:ZERO_HP_EVIDENCE.sha256,
  start:'急救（30%）\n使用者有能力',end:'历史（05%）\n让一名调查员',
  document:'已导入CoC7守秘人规则书 Version1810，第47页（扫描页55），止血急救、稳定濒死与后续重试；固定原件SHA-256 c5c8b2dbdd897bd0',
};
export const ESCAPE_COMBAT_EVIDENCE:RuleEvidenceDefinition={
  id:'rule-coc7-escape-combat-c5c8b2dbdd897bd0',rawFile:ZERO_HP_EVIDENCE.rawFile,sha256:ZERO_HP_EVIDENCE.sha256,
  start:'Escaping Close Combat',end:'护甲\nArmor',
  document:'已导入CoC7守秘人规则书 Version1810，第86页（扫描页94），脱离近身战斗；固定原件SHA-256 c5c8b2dbdd897bd0',
  textSha256:'4d688056eb096ed6cb97b96f5383a7e4c5e9bfee587f9e9f6e4d43b6c574f90e',
};
/** The store assigns content-addressed IDs. Verify the cited block, never guess an unknown ID. */
export function matchesRuleEvidence(source:SourceBlock,definition:RuleEvidenceDefinition):boolean {
  return !!definition.textSha256&&source.document===definition.document&&createHash('sha256').update(source.text).digest('hex')===definition.textSha256;
}

/** Ground a supported mechanical contract before asking a model to use it. */
export function readRuleEvidence(def:RuleEvidenceDefinition,root=resolve('data/knowledge')):SourceBlock|null {
  const rawRoot=resolve(root,'raw'),candidate=resolve(rawRoot,def.rawFile);if(!existsSync(candidate))return null;
  const path=realpathSync(candidate),rel=relative(realpathSync(rawRoot),path);
  if(isAbsolute(rel)||rel==='..'||rel.startsWith('..\\')||rel.startsWith('../'))throw Error('固定规则原件路径越界');
  if(statSync(path).size>2_000_000)throw Error('固定规则原件超过读取预算');
  const text=readFileSync(path,'utf8');if(createHash('sha256').update(text).digest('hex')!==def.sha256)throw Error('固定规则原件哈希变化，不能静默使用旧摘录定位');
  const start=text.indexOf(def.start),end=text.indexOf(def.end,start+def.start.length);
  if(start<0||end<0||text.indexOf(def.start,start+def.start.length)>=0||end-start>8000)throw Error('固定规则段落定位不唯一或超出预算');
  return {id:def.id,document:def.document,text:text.slice(start,end).trim()};
}

/** Preparation evidence retained verbatim from the reviewed preparation archive. */
const PREPARATION_RULE_EVIDENCE:SourceBlock[]=[
  {
    "id": "coc7-rule-conversion",
    "document": "规则伴随资料：Chaosium Conversion Guidelines pp.390–392（非模组原文）",
    "text": "出处：https://www.chaosium.com/content/FreePDFs/CoC%207/CHA23135-Conv%20-%20Call%20of%20Cthulhu%207th%20Edition%20Conversion%20Guidelines.pdf 。旧版STR/CON/SIZ/DEX/APP/INT/POW通常乘5转七版；EDU超过18另查表。怪物与NPC的HP、MOV、技能百分数通常保留，体格按七版STR+SIZ计算；负DB的-1d4/-1d6改为-1/-2。格斗从相应攻击选取：普通人类旧版拳击基础50而七版斗殴基础25，因此旧拳击先减25，再与其他适用格斗技能比较取高；怪物不套人类基础差。换算同时引用本条和模组原值，不能把规则归给模组。项目适配推导：按小时的旧版属性消减可同比换算以保留原时长，须明确标为适配推导，不冒充官方逐条裁定。MP、SAN及伤害不乘5。"
  },
  {
    "id": "coc7-rule-preparation",
    "document": "规则伴随资料：已导入七版守秘人规则，闪避/战斗/体格；与项目备团裁定分开标注",
    "text": "七版基础规则：未给训练后闪避值时，基础闪避为DEX的一半向下取整；明确给出的NPC闪避优先。STR+SIZ在2–64时体格-2/DB-2，65–84时-1/-1，85–124时0/0，125–164时1/+1d4，165–204时2/+1d6。人类通常每轮一个攻击行动；怪物多次攻击须看其描述，不能把多种武器都当额外攻击。原文无装甲/自然护甲且明确是普通无甲人时可记0，未知怪物护甲不可据此补0。以下为项目备团裁定，不冒充官方或模组原值：在原文有固定HP、DEX、攻击成功率、伤害、DB与防御描述时，可用基础闪避补缺；原文未说明多重攻击时将该固定攻击登记为每轮一次，并在keeperNotes明确此项为预先冻结的保守裁定，不在实战依存活率调参。未给武器弹容量/枪型细节时不能凭空发无限子弹，可先只启用来源完整的近战档案并在keeperNotes保留射击待补数据。已死者只留档案，不作为活人出场。不要把缺一个可依法派生的基础值当理由丢掉整份已存在的怪物战斗数据。"
  }
];
export function withKeeperRuleEvidence(sources:SourceBlock[]):SourceBlock[] {
  const ids=new Set(sources.map(s=>s.id));
  return [...sources,...PREPARATION_RULE_EVIDENCE.filter(s=>!ids.has(s.id)).map(s=>structuredClone(s))];
}
