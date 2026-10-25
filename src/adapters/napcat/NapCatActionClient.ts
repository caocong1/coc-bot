/**
 * NapCat 动作客户端
 *
 * 封装向 NapCat 发送 OneBot API 调用的接口
 */

export interface SendMessageOptions {
  groupId?: number;
  userId?: number;
  message: string;
}

/** 出站消息：CQ 码字符串或 OneBot 消息段数组 */
export type OutgoingMessage = string | Array<{ type: string; data: Record<string, unknown> }>;

export type GroupMessageSentListener = (groupId: number, message: OutgoingMessage, messageId: number) => void;

/** 查人只需要身份字段，不向 agent 暴露成员的其他个人资料。 */
export interface GroupMemberInfo {
  group_id: number;
  user_id: number;
  nickname: string;
  card: string;
  role: string;
}

interface OneBotApiResult {
  status: string;
  retcode: number;
  data: Record<string, unknown> | null;
  echo?: string;
}

export class NapCatActionClient {
  private httpUrl: string;
  private token: string;
  private sentListeners: GroupMessageSentListener[] = [];

  constructor(httpUrl: string, token?: string) {
    this.httpUrl = httpUrl.replace(/\/+$/, '');
    this.token = token ?? '';
  }

  /* ───────── core send ───────── */

  async sendGroupMessage(groupId: number, message: OutgoingMessage): Promise<number> {
    const res = await this.callApi('send_group_msg', {
      group_id: groupId,
      message,
    });
    const messageId = (res.data?.message_id as number) ?? 0;
    // 发送失败（如被禁言）时 NapCat 也返回 HTTP 200 + status=failed：不当作已发出
    if (res.status === 'failed') return messageId;
    for (const listener of this.sentListeners) {
      try { listener(groupId, message, messageId); } catch (err) { console.error('[NapCat] sent listener error', err); }
    }
    return messageId;
  }

  /** 监听本 bot 发出的群消息（用于把 bot 自己的发言记入聊天记录） */
  onGroupMessageSent(listener: GroupMessageSentListener): void {
    this.sentListeners.push(listener);
  }

  async sendPrivateMessage(userId: number, message: string): Promise<number> {
    const res = await this.callApi('send_private_msg', {
      user_id: userId,
      message,
    });
    return (res.data?.message_id as number) ?? 0;
  }

  async sendMessage(opts: SendMessageOptions): Promise<number> {
    if (opts.groupId) return this.sendGroupMessage(opts.groupId, opts.message);
    if (opts.userId) return this.sendPrivateMessage(opts.userId, opts.message);
    throw new Error('Either groupId or userId must be provided');
  }

  /* ───────── query apis ───────── */

  async getLoginInfo(): Promise<{ user_id: number; nickname: string }> {
    const res = await this.callApi('get_login_info', {});
    return res.data as { user_id: number; nickname: string };
  }

  async getGroupList(): Promise<Array<{ group_id: number; group_name: string }>> {
    const res = await this.callApi('get_group_list', {});
    return (res.data as unknown as Array<{ group_id: number; group_name: string }>) ?? [];
  }

  async getGroupMemberInfo(groupId: number, userId: number): Promise<Record<string, unknown>> {
    const res = await this.callApi('get_group_member_info', {
      group_id: groupId,
      user_id: userId,
    });
    return res.data ?? {};
  }

  async getGroupMemberList(groupId: number, noCache = false): Promise<GroupMemberInfo[]> {
    const data = await this.callAction<unknown>('get_group_member_list', {
      group_id: groupId,
      no_cache: noCache,
    });
    if (!Array.isArray(data)) throw new Error('OneBot 群成员列表格式错误');
    return data.map((value) => {
      if (!value || typeof value !== 'object') throw new Error('OneBot 群成员记录格式错误');
      const member = value as Record<string, unknown>;
      const userId = Number(member.user_id);
      if (!Number.isSafeInteger(userId) || userId <= 0 || Number(member.group_id) !== groupId) {
        throw new Error('OneBot 群成员标识或群号错误');
      }
      return {
        group_id: groupId,
        user_id: userId,
        nickname: typeof member.nickname === 'string' ? member.nickname : '',
        card: typeof member.card === 'string' ? member.card : '',
        role: typeof member.role === 'string' ? member.role : '',
      };
    });
  }

  async deleteMsg(messageId: number): Promise<void> {
    await this.callApi('delete_msg', { message_id: messageId });
  }

  /**
   * 向群聊发送图片（本地文件路径）。
   * 若提供 caption，先发一条说明文字，间隔 400ms 再发图。
   * @param imagePath 本机绝对路径，如 /data/knowledge/images/file-abc/img-001.jpg
   */
  async sendGroupImage(groupId: number, imagePath: string, caption?: string): Promise<void> {
    if (caption) {
      await this.sendGroupMessage(groupId, caption);
      await new Promise<void>((r) => setTimeout(r, 400));
    }
    // OneBot v11 CQ 码：file:/// + 正斜杠路径（Windows 路径也要转斜杠）
    const normalizedPath = imagePath.replace(/\\/g, '/');
    const cqMsg = `[CQ:image,file=file:///${normalizedPath.replace(/^\//, '')}]`;
    await this.sendGroupMessage(groupId, cqMsg);
  }

  /** 通用 OneBot/NapCat API 调用（返回 data 字段） */
  async callAction<T = unknown>(action: string, params: Record<string, unknown>): Promise<T> {
    const res = await this.callApi(action, params);
    if (res.status === 'failed' || (res.retcode !== 0 && res.retcode !== 1)) {
      throw new Error(`OneBot API ${action} failed (retcode=${res.retcode}): ${(res as unknown as Record<string, unknown>).message ?? ''}`);
    }
    return res.data as T;
  }

  /* ───────── internal ───────── */

  private async callApi(action: string, params: Record<string, unknown>): Promise<OneBotApiResult> {
    const url = `${this.httpUrl}/${action}`;
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.token) {
        headers['Authorization'] = `Bearer ${this.token}`;
      }
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
        // 防止连接异常时无限挂起（NapCat 正常响应在 1 秒内）
        signal: AbortSignal.timeout(30_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`OneBot API ${action} failed (${response.status}): ${text}`);
      }

      return (await response.json()) as OneBotApiResult;
    } catch (err) {
      console.error(`[NapCat] API call ${action} error:`, err);
      throw err;
    }
  }
}
