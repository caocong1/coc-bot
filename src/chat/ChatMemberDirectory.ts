import type { GroupMemberInfo, NapCatActionClient } from '../adapters/napcat/NapCatActionClient';

export interface GroupMemberSnapshot {
  members: readonly GroupMemberInfo[];
  fetchedAt: string;
}

/** 每群按需读取的短期名单缓存；不写聊天档案，也不决定找谁或是否 @。 */
export class ChatMemberDirectory {
  private cached: GroupMemberSnapshot | null = null;
  private expiresAt = 0;
  private pending: Promise<GroupMemberSnapshot> | null = null;

  constructor(
    private readonly napcat: Pick<NapCatActionClient, 'getGroupMemberList'>,
    private readonly groupId: number,
  ) {}

  async get(refresh = false): Promise<GroupMemberSnapshot> {
    if (this.pending) return this.pending;
    if (!refresh && this.cached && Date.now() < this.expiresAt) return this.cached;
    this.pending = this.load();
    try {
      return await this.pending;
    } finally {
      this.pending = null;
    }
  }

  private async load(): Promise<GroupMemberSnapshot> {
    // 本地缓存到期或显式刷新时，也绕过 NapCat 的旧名单缓存。
    const members = await this.napcat.getGroupMemberList(this.groupId, true);
    const snapshot = {
      members: [...new Map(members.map((member) => [member.user_id, member])).values()]
        .sort((a, b) => a.user_id - b.user_id),
      fetchedAt: new Date().toISOString(),
    };
    this.cached = snapshot;
    this.expiresAt = Date.now() + 5 * 60_000;
    return snapshot;
  }
}
