import type { CommandContext, CommandHandler, CommandResult } from '../CommandRegistry';
import type { ParsedCommand } from '../CommandParser';
import type { CampaignHandler } from '../../runtime/CampaignHandler';
import type { RoomCommand } from './RoomCommand';
import type { Database } from 'bun:sqlite';
import { message } from '../../keeper/runtime';

export const TRPG_HELP=`跑团：准备好后直接描述调查员的行动和台词，Keeper 会读卡、裁定和掷骰。
首次体验：.trpg demo；其他玩家 .trpg join 加入原创短团。
正式开团：.trpg create / join 房间ID / pc 角色名 / start 房间ID / ready
（房间剧本和完整角色卡仍在 Web 选择；全员准备后开始。）
.trpg status / recap：现状、已知事实回顾
.trpg hint：明确请求轻量协助，不泄露未发现信息
.trpg accept：接受待定失败
.trpg push 新的方法：孤注一掷，需要承担事先说明的更严重后果
.trpg luck 点数：明确花幸运改变待定技能检定（大失败不可）
.trpg retry：恢复未完成裁定或未交付回复，不重掷
.trpg pause / resume / end：房主或群管理员控制团
自由骰命令仅供参考，不会改写正式跑团判定。`;

export class TrpgCommand implements CommandHandler {
  name='trpg';aliases=['campaign'];description='AI守秘人：自然语言RP、开团、回顾、检定选择（.trpg help）';
  constructor(private db:Database,private keeper:CampaignHandler|null,private room:RoomCommand){}
  async handle(ctx:CommandContext,cmd:ParsedCommand):Promise<CommandResult> {
    const sub=(cmd.args[0]??'help').toLowerCase();
    if(sub==='help')return {text:TRPG_HELP};
    if(['create','list','info','pc','ready','cancel'].includes(sub)||sub==='start'||sub==='join'&&cmd.args.length>1)return this.room.handle(ctx,{...cmd,name:'room'});
    if(!ctx.groupId||ctx.messageType!=='group')return {text:'请在目标跑团群使用 .trpg。房间与角色卡也可通过 Web 准备。',error:true};
    if(!this.keeper)return {text:'尚未配置跑团 AI 模型。',error:true};
    const groupId=ctx.groupId;const state=this.keeper.getSession(groupId);
    const controls=['pause','resume','end','stop','off'];
    if(controls.includes(sub)) {
      const legacy=this.db.query<{creator_qq_id:number},[number]>("SELECT r.creator_qq_id FROM campaign_rooms r JOIN kp_sessions s ON s.id=r.kp_session_id WHERE s.group_id=? AND s.status IN ('running','paused') LIMIT 1").get(groupId);
      const permitted=this.keeper.canControl(groupId,ctx.userId,ctx.senderRole)||legacy?.creator_qq_id===ctx.userId||['owner','admin'].includes(ctx.senderRole??'');
      if(!permitted)return {text:'只有房主或本群管理员可以控制本团。',error:true};
      if(sub==='pause')return {text:this.keeper.pauseSession(groupId)};
      if(sub==='resume')return {text:'',campaignOutput:await this.keeper.resumeSession(groupId)};
      return {text:this.keeper.stopSession(groupId)};
    }
    if(sub==='demo')return {text:'',campaignOutput:await this.keeper.startDemo(groupId,ctx.userId)};
    if(sub==='join')return {text:'',campaignOutput:await this.keeper.joinDemo(groupId,ctx.userId)};
    if(!state||!this.keeper.isMember(state,ctx.userId))return {text:'当前没有你的新内核跑团。可 .trpg demo 体验或加入房间。',error:true};
    if(sub==='status')return {text:'',campaignOutput:message(this.keeper.status(groupId,ctx.userId))};
    if(sub==='retry')return {text:'',campaignOutput:await this.keeper.retry(groupId,ctx.userId,ctx.senderRole)};
    if(['recap','hint','push','luck','accept'].includes(sub)) {
      const text=cmd.args.slice(1).join(' ').trim();
      if(sub==='push'&&!text)return {text:'用法：.trpg push 新的做法。先说明这次如何加大投入或冒险。',error:true};
      if(sub==='luck'&&!/^\d{1,3}$/.test(text))return {text:'用法：.trpg luck 点数；只能使用本人的幸运。',error:true};
      return {text:'',campaignOutput:await this.keeper.input(groupId,ctx.userId,text||({recap:'回顾我们已经知道的情况。',hint:'请轻微整理我们已经发现的信息，保留自己推理的空间。',accept:'接受上次失败的后果。'} as Record<string,string>)[sub],sub as 'recap'|'hint'|'push'|'luck'|'accept')};
    }
    return {text:TRPG_HELP};
  }
}
