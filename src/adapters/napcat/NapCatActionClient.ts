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

export class NapCatDeliveryUncertainError extends Error {
  constructor() {
    super('没有成功回执（缺少有效的直接发送回执），QQ投递结果不明；本地历史有消息不能证明群成员已收到，不能断言已发送或未发送。不要直接重发或换个说法再发；先核对最新群记录或等待实际反馈。');
    this.name = 'NapCatDeliveryUncertainError';
  }
}

function numericId(value: unknown): number {
  const id = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(id) ? id : 0;
}

/** 保留完整异常链及系统错误字段，不把 Error JSON 化成空对象。 */
function errorDetails(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => errorDetails(item, seen));
  const standard = Object.fromEntries(['name', 'message', 'stack'].filter((key) => key in value)
    .map((key) => [key, (value as Record<string, unknown>)[key]]));
  return { ...standard,
    ...Object.fromEntries(Object.getOwnPropertyNames(value).map((key) =>
      [key, errorDetails((value as Record<string, unknown>)[key], seen)])) };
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

  async sendGroupMessage(groupId: number, message: OutgoingMessage, observeAs: OutgoingMessage = message): Promise<number> {
    let messageId = 0;
    try {
      const res = await this.callApi('send_group_msg', { group_id: groupId, message });
      // 仅接受本次发送的明确成功回执；retcode=1（异步受理）也不是成功。
      if (res.status === 'ok' && res.retcode === 0) messageId = numericId(res.data?.message_id);
    } catch {
      // callApi 已完整记录原始返回/异常；超时、断流后既不重发，也不从本地历史补造成功。
    }
    if (!messageId) throw new NapCatDeliveryUncertainError();
    for (const listener of this.sentListeners) {
      try { listener(groupId, observeAs, messageId); } catch (err) { console.error('[NapCat] sent listener error', err); }
    }
    return messageId;
  }

  /** 音频单独成一条消息；观察记录只保存受控引用，不将 Base64/宿主路径写入聊天历史。 */
  async sendGroupAudio(groupId: number, input: { ref: string; file: string; name: string; delivery: 'voice' | 'file' }): Promise<number> {
    const type = input.delivery === 'voice' ? 'record' : 'file';
    return this.sendGroupMessage(groupId,
      [{ type, data: { file: input.file, name: input.name } }],
      [{ type, data: { file: input.ref, name: input.name } }]);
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

  private async callApi(action: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<OneBotApiResult> {
    const url = `${this.httpUrl}/${action}`;
    const startedAt = Date.now();
    // 不记录 token、请求头或媒体请求体；目标和请求号用于关联完整响应与异常。
    const context = { requestId: crypto.randomUUID(), action, groupId: params.group_id, userId: params.user_id };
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
        signal: signal ?? AbortSignal.timeout(30_000),
      });

      const rawBody = await response.text();
      const logResponse = () => console.log(`[NapCat] API response ${JSON.stringify({
        ...context, httpStatus: response.status, elapsedMs: Date.now() - startedAt, rawBody,
      })}`);
      // 发送的原始成功/失败返回均完整保留；其他接口只记录错误，避免群历史常规日志膨胀。
      let responseLogged = false;
      if (action === 'send_group_msg' || action === 'send_private_msg' || !response.ok) {
        logResponse(); responseLogged = true;
      }
      if (!response.ok) throw new Error(`OneBot API ${action} failed (${response.status}): ${rawBody}`);
      let result: OneBotApiResult;
      try {
        result = JSON.parse(rawBody) as OneBotApiResult;
      } catch (error) {
        if (!responseLogged) logResponse();
        throw error;
      }
      if (!responseLogged && (result?.status !== 'ok' || result?.retcode !== 0)) logResponse();
      return result;
    } catch (err) {
      console.error(`[NapCat] API error ${JSON.stringify({
        ...context, elapsedMs: Date.now() - startedAt, error: errorDetails(err),
      })}`);
      throw err;
    }
  }
}
