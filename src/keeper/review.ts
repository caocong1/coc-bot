import type { KeeperDraft } from './types';
import { bool, exact, integer, list, strings } from './validation';

export interface NarrationCorrection {audience:'all'|number;remove:string[]}
/** A reviewer may point out exact text already seen by that narrator, never inject
 * hidden facts or another audience's messages into its repair context. */
export function parseReview(value:unknown,draft:KeeperDraft) {
  const review=exact(value,['approved','issues','corrections'],'review');
  const approved=bool(review.approved),issues=strings(review.issues,'issues',12);
  const corrections=list(review.corrections??[],'corrections',20).map(value=>{
    const row=exact(value,['audience','remove'],'correction');
    const rawAudience=typeof row.audience==='string'&&/^[1-9]\d{0,15}$/.test(row.audience)?Number(row.audience):row.audience;
    const audience:NarrationCorrection['audience']=rawAudience==='all'?'all':integer(rawAudience,1,Number.MAX_SAFE_INTEGER,'audience');
    const text=audience==='all'?draft.publicText:draft.privateTexts.find(p=>p.userId===audience)?.text;
    if(text===undefined)throw new Error('复核修正的读者不存在');
    const remove=strings(row.remove,'remove',12);
    if(!remove.length||remove.some(span=>span.length>1000||!text.includes(span)))throw new Error('复核修正必须引用同一读者草稿中的原句，不能注入新信息');
    return {audience,remove};
  });
  if(approved&&corrections.length)throw new Error('复核仍要求修正，不能标记通过');
  return {approved,issues,corrections};
}
