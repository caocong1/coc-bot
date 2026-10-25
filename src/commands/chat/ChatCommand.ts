/**
 * 聊天模式指令：.chat
 *
 *   .chat                     查看状态
 *   .chat on / off            开启/关闭聊天模式（群主/管理员/CHAT_ADMINS）
 *   .chat persona             查看人设
 *   .chat persona set <文本>  设置本群人设核心（管理）
 *   .chat persona global <文本> 设置全局人设核心（仅 CHAT_ADMINS）
 *   .chat persona history     人设版本历史
 *   .chat persona rollback <版本号>  回滚（管理）
 *   .chat memory [@某人]      看看 bot 记得你（或某人）什么
 *   .chat forget [@某人]      让 bot 忘掉关于你（管理可指定他人）的所有记忆
 *   .chat reset               重置 agent 会话（管理；长期记忆不受影响）
 *   .chat sleep               立刻做一次睡眠整理（管理）
 *   .chat think               查看 bot 上一轮的内心独白（管理）
 */

import type { ChatManager } from '../../chat/ChatManager';
import { formatTime } from '../../chat/PromptBuilder';
import type { ParsedCommand } from '../CommandParser';
import type { CommandContext, CommandHandler, CommandResult } from '../CommandRegistry';

const HELP = [
  '聊天模式 .chat：',
  '.chat — 状态',
  '.chat on / off — 开关（管理）',
  '.chat persona [set|global|history|rollback] — 人设',
  '.chat memory [@某人] — 看看 bot 记得什么',
  '.chat forget [@某人] — 让 bot 忘掉关于你的记忆',
  '.chat reset / sleep / think — 重置会话 / 立即睡眠整理 / 看内心独白（管理）',
].join('\n');

export class ChatCommand implements CommandHandler {
  name = 'chat';
  aliases = [];
  description = '聊天模式（AI 自由聊天）：.chat on/off/persona/memory';

  constructor(private readonly manager: ChatManager) {}

  async handle(ctx: CommandContext, cmd: ParsedCommand): Promise<CommandResult> {
    if (!ctx.groupId) return { text: '聊天模式只能在群里用。' };
    const groupId = ctx.groupId;
    const sub = (cmd.args[0] ?? '').toLowerCase();
    const isAdmin = this.manager.isAdmin(ctx.userId, ctx.senderRole);
    const needAdmin = (): CommandResult | null => (isAdmin ? null : { text: '这个操作需要群主、群管理员或 CHAT_ADMINS 权限。', error: true });

    switch (sub) {
      case '':
      case 'status':
        return { text: this.manager.statusText(groupId) };
      case 'help':
        return { text: HELP };
      case 'on':
      case 'off': {
        const denied = needAdmin();
        if (denied) return denied;
        return { text: sub === 'on' ? await this.manager.enable(groupId) : this.manager.disable(groupId) };
      }
      case 'reset': {
        const denied = needAdmin();
        if (denied) return denied;
        return { text: this.manager.resetSession(groupId) };
      }
      case 'sleep': {
        const denied = needAdmin();
        if (denied) return denied;
        if (!this.manager.isEnabled(groupId)) return { text: '聊天模式没开。' };
        if (this.manager.getRuntime(groupId).isRunning) return { text: '正在忙（这一轮还没结束），等会儿再试。' };
        this.manager.getRuntime(groupId).runTurn({ type: 'sleep', detail: '管理员要求立即睡眠整理' })
          .catch((err) => console.error('[Chat] sleep error:', err));
        return { text: '好，去整理一下记忆。' };
      }
      case 'think': {
        const denied = needAdmin();
        if (denied) return denied;
        return { text: this.manager.lastInnerThought(groupId) };
      }
      case 'persona':
        return this.persona(ctx, groupId, cmd, isAdmin);
      case 'memory':
      case 'memories':
        return this.memory(ctx, groupId, cmd, isAdmin);
      case 'forget':
        return this.forget(ctx, groupId, cmd, isAdmin);
      default:
        return { text: HELP };
    }
  }

  private targetUser(ctx: CommandContext, cmd: ParsedCommand): number {
    const mentioned = ctx.mentionedUsers?.[0];
    if (mentioned) return mentioned;
    const numeric = cmd.args.slice(1).find((a) => /^\d{5,12}$/.test(a));
    return numeric ? Number(numeric) : ctx.userId;
  }

  private persona(ctx: CommandContext, groupId: number, cmd: ParsedCommand, isAdmin: boolean): CommandResult {
    const action = (cmd.args[1] ?? '').toLowerCase();
    const text = cmd.rawArgs.replace(/^\S+\s+\S+\s*/, '').trim();
    const persona = this.manager.persona;

    if (!action) {
      const core = persona.getCore(groupId, this.manager.botName());
      const self = persona.getSelf(groupId);
      return {
        text: `【身份（${core.author === 'default' ? '默认' : `v${core.id}`}）】\n${core.content.slice(0, 600)}\n\n【自我认知（${self.author === 'default' ? '空白' : `v${self.id}，${self.author === 'self' ? '自己写的' : '管理员'}`}）】\n${self.content.slice(0, 600)}`,
      };
    }
    if (action === 'history') {
      const list = persona.history(groupId, 10);
      if (list.length === 0) return { text: '还没有人设修改记录。' };
      return {
        text: list.map((v) => `#${v.id} ${formatTime(v.createdAt, this.manager.config.timezone, true)} ${v.scope.startsWith('self') ? '自我认知' : v.scope === 'core:global' ? '全局身份' : '本群身份'} by ${v.author === 'self' ? 'bot自己' : '管理员'}：${v.reason.slice(0, 40)}`).join('\n'),
      };
    }
    if (!isAdmin) return { text: '修改人设需要群主/管理员。', error: true };
    try {
      if (action === 'set') {
        if (!text) return { text: '用法：.chat persona set <人设文本>', error: true };
        const v = persona.setCore(groupId, text, `管理员 ${ctx.userId} 设置`);
        this.manager.notifyPersonaChanged(groupId, `管理员更新了你在本群的身份设定（v${v.id}），已写入 AGENTS.md：\n${v.content}`);
        return { text: `已更新本群人设（v${v.id}），下一轮起生效。` };
      }
      if (action === 'global') {
        if (!this.manager.config.admins.has(ctx.userId)) return { text: '全局人设只能由 CHAT_ADMINS 修改。', error: true };
        if (!text) return { text: '用法：.chat persona global <人设文本>', error: true };
        const v = persona.setCore('global', text, `管理员 ${ctx.userId} 设置`);
        this.manager.notifyPersonaChanged('global', `管理员更新了你的全局身份设定（v${v.id}）：\n${v.content}`);
        return { text: `已更新全局人设（v${v.id}）。` };
      }
      if (action === 'rollback') {
        const id = Number(cmd.args[2]);
        if (!Number.isFinite(id)) return { text: '用法：.chat persona rollback <版本号>（版本号见 .chat persona history）', error: true };
        const v = persona.rollback(id, groupId);
        this.manager.notifyPersonaChanged(groupId, `管理员把你的${v.scope.startsWith('self') ? '自我认知' : '身份设定'}回滚到了 #${id}：\n${v.content}`);
        return { text: `已回滚到 #${id}（新版本 v${v.id}）。` };
      }
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), error: true };
    }
    return { text: '用法：.chat persona [set|global|history|rollback]', error: true };
  }

  private memory(ctx: CommandContext, groupId: number, cmd: ParsedCommand, isAdmin: boolean): CommandResult {
    const target = this.targetUser(ctx, cmd);
    if (target !== ctx.userId && !isAdmin) return { text: '只能查看关于你自己的记忆。', error: true };
    const store = this.manager.store;
    const member = store.getMember(groupId, target);
    const memories = store.listMemories(groupId, { subjectUserId: target, limit: 15 });
    if (!member && memories.length === 0) return { text: '我对这个人还没什么印象。' };
    const lines = [
      `关于 ${member?.card || member?.nickname || target}：好感 ${member?.affinity ?? 0}`,
      `印象：${member?.profile || '（还没写）'}`,
    ];
    if (memories.length > 0) {
      lines.push('记得的事：');
      for (const m of memories) lines.push(`- ${m.content}`);
    }
    return { text: lines.join('\n').slice(0, 1500) };
  }

  private forget(ctx: CommandContext, groupId: number, cmd: ParsedCommand, isAdmin: boolean): CommandResult {
    const target = this.targetUser(ctx, cmd);
    if (target !== ctx.userId && !isAdmin) return { text: '只能让我忘掉关于你自己的事。', error: true };
    const count = this.manager.store.deleteMemoriesAbout(groupId, target);
    if (this.manager.isEnabled(groupId)) {
      this.manager.getRuntime(groupId).addSystemNote(`QQ ${target} 要求你忘掉关于他的记忆，已删除 ${count} 条记忆和他的档案。之后也别再提起这些内容。`);
    }
    return { text: `好，关于 ${target} 的 ${count} 条记忆和档案已经删掉了。` };
  }
}
