import type { Difficulty, KeeperState, ToolReceipt } from './types';
import { resolveCheck } from './rules';

/** Numeric outcomes are immutable; model-authored purpose/cost prose is data for
 * the audience narrator, never an uneditable automatic transport suffix. */
export function receiptPresentation(receipt:ToolReceipt,before:KeeperState):{text:string;roll?:number;passed?:boolean;pending:boolean;fiction?:Record<string,unknown>} {
  if(receipt.tool==='npc_check')return {text:'',pending:false};
  if(receipt.result.relocation?.participantId.startsWith('npc:'))return {text:'',pending:false}; // Audience prose must establish who actually witnessed the movement.
  const r=receipt.result,name=before.players.find(p=>p.userId===r.userId)?.name??String(r.userId);
  const offer=r.pending??before.offers[String(r.userId)];
  const fiction=receipt.tool==='check'?{purpose:receipt.args.purpose,success:receipt.args.success,failure:receipt.args.failure,pushFailure:receipt.args.pushFailure}
    :receipt.tool==='resolve_failure'&&offer?{choice:receipt.args.choice,purpose:offer.purpose,success:offer.success,failure:offer.failure,pushFailure:offer.pushFailure,method:receipt.args.method}:undefined;
  let text=r.text;
  if(receipt.tool==='check'||receipt.tool==='resolve_failure') {
    const difficulty=(receipt.tool==='check'?receipt.args.difficulty:offer?.difficulty) as Difficulty|undefined;
    const dice=r.roll!==undefined&&r.target!==undefined?resolveCheck(r.roll,r.target,difficulty??'regular').text:null;
    if(receipt.tool==='check') {
      text=`${name} ${String(receipt.args.skill)}：${dice??'检定结果未明'}`;
      if(r.pending?.riskReviewed)text+=`\n接受失败的代价：${r.pending.failure}\n孤注一掷失败的风险：${r.pending.pushFailure}`;
    }
    else if(receipt.args.choice==='accept')text=`${name} 已选择接受这次失败。`;
    else if(receipt.args.choice==='luck')text=`${name} 使用 ${r.luckSpent} 幸运：${dice}`;
    else text=`${name} 孤注一掷：${dice}`;
  }
  if(receipt.tool==='resolve_failure'&&offer?.treatment) {
    for(const update of r.playerUpdates??[]) {
      const patient=before.players.find(p=>p.userId===update.userId);
      if(update.hpGain!==undefined)text+=`\n${patient?.name??update.userId}恢复${update.hpGain}HP${update.wound?.stabilizedUntil?'，暂时稳定一小时，仍需医学救治':''}。`;
    }
    for(const effect of r.playerEffects??[])if(effect.hpLoss)text+=`\n${before.players.find(p=>p.userId===effect.userId)?.name??effect.userId}额外损失${effect.hpLoss}HP${effect.conditions.length?`；${effect.conditions.join('、')}`:''}。`;
  }
  if(receipt.tool.startsWith('combat_'))for(const effect of r.playerEffects??[])if(effect.conditions.length)text+=`\n${before.players.find(p=>p.userId===effect.userId)?.name??effect.userId}：${effect.conditions.join('、')}。`;
  if(r.after)text=[text,receiptPresentation(r.after,before).text].filter(Boolean).join('\n');
  return {text,roll:r.roll,passed:r.passed,pending:!!r.pending,fiction};
}
