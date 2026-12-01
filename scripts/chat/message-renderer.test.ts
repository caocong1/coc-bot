import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { NapCatActionClient } from '../../src/adapters/napcat/NapCatActionClient';
import { ChatManager } from '../../src/chat/ChatManager';
import { loadHarnessConfig } from '../../src/chat/harness/HarnessConfig';
import { ChatStore } from '../../src/chat/ChatStore';
import { MessageRenderer, registerVideo } from '../../src/chat/MessageRenderer';
import { ChatMedia } from '../../src/chat/ChatMedia';

const databases: Database[] = [];
const mediaCleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of mediaCleanup.splice(0).reverse()) close();
  for (const db of databases.splice(0)) db.close();
});

function fixture(responses: Record<string, unknown> = {}) {
  const db = new Database(':memory:');
  databases.push(db);
  const store = new ChatStore(db);
  const calls: string[] = [];
  const napcat = {
    callAction: async (action: string, params: Record<string, unknown>) => {
      expect(action).toBe('get_forward_msg');
      const id = String(params.id ?? '');
      calls.push(id);
      const response = responses[id];
      if (response instanceof Error) throw response;
      return response;
    },
  } as unknown as Pick<NapCatActionClient, 'callAction'>;
  return { store, calls, renderer: new MessageRenderer(store, () => 999, napcat) };
}

function message(userId: number, nickname: string, content: unknown[]) {
  return { user_id: userId, sender: { nickname }, message: content };
}

function text(value: string) {
  return { type: 'text', data: { text: value } };
}

describe('套娃图片过期链接刷新', () => {
  test('同一图片和表情出现在多个群时各有本群引用，已有引用保持兼容', async () => {
    const { store, renderer } = fixture();
    const raw = [{ type: 'image', data: { file: 'shared.png', url: 'https://example.com/shared.png' } },
      { type: 'mface', data: { url: 'https://example.com/sticker.png', summary: '同款表情' } }];
    const first = await renderer.render(1, 'first-group', raw);
    const second = await renderer.render(2, 'second-group', raw);
    const again = await renderer.render(2, 'second-group-again', raw);
    for (let i = 0; i < first.images.length; i++) {
      expect(second.images[i].ref).not.toBe(first.images[i].ref);
      expect(again.images[i].ref).toBe(second.images[i].ref);
      expect(store.getMedia(first.images[i].ref)!.groupId).toBe(1);
      expect(store.getMedia(second.images[i].ref)!.groupId).toBe(2);
    }
  });

  async function setup(responseGroup = 1, replaceFile = false) {
    const paths: string[] = [];
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfYsAAAAASUVORK5CYII=', 'base64');
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(request) {
      const path = new URL(request.url).pathname;
      paths.push(path);
      return path.startsWith('/fresh/') ? new Response(png, { headers: { 'content-type': 'image/png' } }) : new Response('expired', { status: 400 });
    } });
    mediaCleanup.push(() => server.stop(true));
    const dir = mkdtempSync(join(tmpdir(), 'coc-image-refresh-'));
    mediaCleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const { store, renderer } = fixture();
    const picture = (i: number, fresh = false) => ({ type: 'image', data: {
      file: replaceFile && fresh ? `different-${i}.png` : `nested-${i}.png`, url: `${server.url}${fresh ? 'fresh' : 'expired'}/${i}`,
    } });
    const raw = [{ type: 'forward', data: { content: [message(101, '外层', [
      { type: 'forward', data: { content: [message(102, '内层', [picture(0), picture(1)])] } },
    ])] } }];
    const rendered = await renderer.render(1, 'root', raw);
    store.insertMessage({ groupId: 1, messageId: 'root', userId: 101, senderName: '转发者',
      content: rendered.content, segments: raw, isSelf: false });
    const actions: string[] = [];
    const napcat = { callAction: async (action: string, params: Record<string, unknown>) => {
      actions.push(action);
      if (action === 'get_msg') {
        expect(params.message_id).toBe('root');
        return { group_id: responseGroup, message: [{ type: 'forward', data: { id: 'outer' } }] };
      }
      expect(action).toBe('get_forward_msg');
      if (params.id === 'outer') return { messages: [message(101, '外层', [{ type: 'forward', data: { id: 'inner' } }])] };
      expect(params.id).toBe('inner');
      return { messages: [message(102, '内层', [picture(0, true), picture(1, true)])] };
    } } as unknown as Pick<NapCatActionClient, 'callAction'>;
    return { store, paths, actions, refs: rendered.images.map((image) => image.ref), media: new ChatMedia(store, dir, napcat), png };
  }

  test('从本群原消息逐层拉取新URL，一次刷新保留全部图片引用和原始来源', async () => {
    const f = await setup();
    const before = f.store.getMedia(f.refs[0])!;
    for (const ref of f.refs) expect((await f.media.loadForModel(ref)).data).toEqual(new Uint8Array(f.png));
    expect(f.paths).toEqual(['/expired/0', '/fresh/0', '/fresh/1']);
    expect(f.actions).toEqual(['get_msg', 'get_forward_msg', 'get_forward_msg']);
    const after = f.store.getMedia(f.refs[0])!;
    expect(after.url).not.toBe(before.url);
    expect({ ...after, url: before.url }).toEqual(before);
  });

  test('NapCat返回其他群的原消息时拒绝刷新，不请求内层转发或下载其他群图片', async () => {
    const f = await setup(2);
    const before = f.store.getMedia(f.refs[0]);
    await expect(f.media.loadForModel(f.refs[0])).rejects.toThrow('不属于本群');
    expect(f.actions).toEqual(['get_msg']);
    expect(f.paths).toEqual(['/expired/0']);
    expect(f.store.getMedia(f.refs[0])).toEqual(before);
  });

  test('原消息换成另一张图片时不能把新图当成原引用，刷新失败也保留旧来源', async () => {
    const f = await setup(1, true);
    const before = f.store.getMedia(f.refs[0]);
    await expect(f.media.loadForModel(f.refs[0])).rejects.toThrow('没有这张图片的可用新链接');
    expect(f.paths).toEqual(['/expired/0']);
    expect(f.store.getMedia(f.refs[0])).toEqual(before);
  });

  test('重复登记只更新同群同文件的非空URL，不覆盖首次来源或跨群引用', () => {
    const { store } = fixture();
    const input = { ref: 'img-12345678', groupId: 1, messageId: 'first', file: 'original.png',
      url: 'https://example.com/old', isSticker: false, summary: '首次资料' };
    store.addMedia(input);
    const before = store.getMedia(input.ref)!;
    store.addMedia({ ...input, messageId: 'second', url: 'https://example.com/new', isSticker: true, summary: '不同资料' });
    expect(store.getMedia(input.ref)).toEqual({ ...before, url: 'https://example.com/new' });
    for (const change of [{ groupId: 2 }, { file: 'different.png' }, { url: '' }]) {
      store.addMedia({ ...input, url: 'https://example.com/forbidden', ...change });
      expect(store.getMedia(input.ref)).toEqual({ ...before, url: 'https://example.com/new' });
    }
  });
});

describe('聊天视频引用', () => {
  test('CQ视频保留文件与解码后的地址，同文件在不同群中有各自引用', async () => {
    const { renderer, store } = fixture();
    const cq = '[CQ:video,file=clip.mp4,url=https://example.com/video?a=1&amp;b=2]';
    const first = await renderer.render(1, '10', cq);
    const second = await renderer.render(2, '10', cq);
    const firstRef = first.content.match(/vid-[0-9a-f]{12}/)![0];
    const secondRef = second.content.match(/vid-[0-9a-f]{12}/)![0];
    expect(firstRef).not.toBe(secondRef);
    expect(store.getMedia(firstRef)).toMatchObject({ groupId: 1, messageId: '10', file: 'clip.mp4', url: 'https://example.com/video?a=1&b=2' });
    expect(first.images).toHaveLength(0);
  });

  test('引用旧视频时从原消息段补登记，并保留原消息号', async () => {
    const { renderer, store } = fixture();
    const data = { file: 'old.mp4', url: 'https://example.com/old' };
    store.insertMessage({ groupId: 1, messageId: '10', userId: 101, senderName: '群友', content: '[视频]', segments: [{ type: 'video', data }], isSelf: false });
    const rendered = await renderer.render(1, '11', [{ type: 'reply', data: { id: '10' } }, text('看看内容')]);
    const ref = registerVideo(store, 1, '10', data);
    expect(rendered.content).toContain(`[引用视频 ${ref}]`);
    expect(store.getMedia(ref)!.messageId).toBe('10');
  });

  test('引用合并转发时视频归属原始转发消息，不归属当前提问消息', async () => {
    const data = { file: 'original.mp4', url: 'https://example.com/original' };
    const { renderer, store } = fixture({ forwarded: { messages: [message(101, '群友', [{ type: 'video', data }])] } });
    store.insertMessage({ groupId: 1, messageId: '10', userId: 101, senderName: '群友', content: '[转发]',
      segments: [{ type: 'forward', data: { id: 'forwarded' } }], isSelf: false });
    const rendered = await renderer.render(1, '11', [{ type: 'reply', data: { id: '10' } }, text('核实一下')]);
    const ref = rendered.content.match(/vid-[0-9a-f]{12}/)![0];
    expect(store.getMedia(ref)).toMatchObject({ groupId: 1, messageId: '10', file: data.file });
    expect(ref).toBe(registerVideo(store, 1, '10', data));
  });

  test('合并转发中的视频也能登记和引用', async () => {
    const { renderer, store } = fixture({ forwarded: { messages: [message(101, '群友', [{ type: 'video', data: { file: 'forward.mp4', url: 'https://example.com/forward' } }])] } });
    const rendered = await renderer.render(1, '12', [{ type: 'forward', data: { id: 'forwarded' } }]);
    const ref = rendered.content.match(/vid-[0-9a-f]{12}/)![0];
    expect(store.getMedia(ref)).toMatchObject({ groupId: 1, messageId: '12', file: 'forward.mp4' });
  });
});

describe('聊天合并转发展开', () => {
  test('逐层拉取任意深度的转发 ID，并保留深层图片', async () => {
    const responses: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) {
      responses[`level-${i}`] = {
        messages: [message(1000 + i, `成员${i}`, [
          text(`第${i + 1}层`),
          ...(i === 29
            ? [{ type: 'image', data: { file: 'deep.png', url: 'https://example.com/deep.png' } }]
            : [{ type: 'forward', data: { id: `level-${i + 1}` } }]),
        ])],
      };
    }
    const { renderer, calls } = fixture(responses);

    const rendered = await renderer.render(1, 'root-message', [{ type: 'forward', data: { id: 'level-0' } }]);

    expect(calls).toHaveLength(30);
    expect(rendered.content).toContain('第1层');
    expect(rendered.content).toContain('成员29(1029): 第30层');
    expect(rendered.images).toHaveLength(1);
    expect(rendered.images[0].url).toBe('https://example.com/deep.png');
    expect(rendered.content).toContain(`[图片 ${rendered.images[0].ref}]`);
  });

  test('展开 NapCat 内联 content 和 node，不依赖再次查询内层 ID', async () => {
    const { renderer, calls } = fixture({
      root: {
        messages: [{
          type: 'node',
          data: {
            user_id: 10,
            nickname: '节点成员',
            content: [text('节点外层'), {
              type: 'forward',
              data: {
                id: 'inline-only',
                content: [message(20, '内层成员', [text('内联深层')])],
              },
            }],
          },
        }],
      },
    });

    const rendered = await renderer.render(1, 'root-message', [{ type: 'forward', data: { id: 'root' } }]);

    expect(calls).toEqual(['root']);
    expect(rendered.content).toContain('节点成员(10): 节点外层');
    expect(rendered.content).toContain('内层成员(20): 内联深层');
  });

  test('引用旧转发消息时展开全部嵌套内容', async () => {
    const { store, renderer } = fixture({
      quoted: {
        messages: [message(10, '外层', [text('外层原话'), {
          type: 'forward', data: { id: 'nested' },
        }])],
      },
      nested: { messages: [message(20, '内层', [text('套娃最深处')])] },
    });
    store.insertMessage({
      groupId: 1, messageId: 'quoted-message', userId: 10, senderName: '转发者',
      content: '[合并转发的聊天记录]', segments: [{ type: 'forward', data: { id: 'quoted' } }], isSelf: false,
    });

    const rendered = await renderer.render(1, 'reply-message', [
      { type: 'reply', data: { id: 'quoted-message' } },
      text('看这个'),
    ]);

    expect(rendered.replyToMessageId).toBe('quoted-message');
    expect(rendered.content).toContain('[回复 #quoted-message 转发者:');
    expect(rendered.content).toContain('外层原话');
    expect(rendered.content).toContain('套娃最深处');
    expect(rendered.content).toContain('看这个');
  });

  test('循环转发不递归失控，读取失败也不丢同条消息的其他文字', async () => {
    const { renderer, calls } = fixture({
      cycle: { messages: [message(10, '循环', [text('循环前'), { type: 'forward', data: { id: 'cycle' } }])] },
      broken: new Error('expired'),
    });

    const cyclic = await renderer.render(1, 'cycle-message', [{ type: 'forward', data: { id: 'cycle' } }]);
    const failed = await renderer.render(1, 'failed-message', [
      { type: 'forward', data: { id: 'broken' } },
      text('后续文字仍在'),
    ]);

    expect(calls).toEqual(['cycle', 'broken']);
    expect(cyclic.content).toContain('循环前');
    expect(cyclic.content).toContain('循环引用');
    expect(failed.content).toContain('读取失败');
    expect(failed.content).toContain('后续文字仍在');
  });

  test('引用转发已过期时保留此前保存的展开文本', async () => {
    const { store, renderer } = fixture({ expired: new Error('expired') });
    store.insertMessage({
      groupId: 1, messageId: 'old-message', userId: 10, senderName: '旧转发者',
      content: '[合并转发开始]\n旧成员: 已保存的深层内容\n[合并转发结束]',
      segments: [{ type: 'forward', data: { id: 'expired' } }], isSelf: false,
    });

    const rendered = await renderer.render(1, 'reply-message', [
      { type: 'reply', data: { id: 'old-message' } },
      text('继续讨论'),
    ]);

    expect(rendered.content).toContain('已保存的深层内容');
    expect(rendered.content).not.toContain('读取失败');
    expect(rendered.content).toContain('继续讨论');
  });
});

describe('聊天转发入库顺序', () => {
  test('转发等待 NapCat 时，同群后续普通消息不会抢先入库', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coc-forward-order-'));
    const previousDataDir = process.env.CHAT_DATA_DIR;
    process.env.CHAT_DATA_DIR = dir;
    const db = new Database(':memory:');
    let releaseForward = () => {};
    const forwardGate = new Promise<void>((resolve) => { releaseForward = resolve; });
    const napcat = {
      onGroupMessageSent: () => {},
      callAction: async (action: string) => {
        expect(action).toBe('get_forward_msg');
        await forwardGate;
        return { messages: [message(10, '转发成员', [text('转发正文')])] };
      },
    } as unknown as NapCatActionClient;
    const manager = new ChatManager({
      db, napcat, serverPort: 1, getSelfId: () => 999, getSelfName: () => '测试机器人',
      isCampaignActive: () => false, embedder: null,
      harnessConfig: { ...loadHarnessConfig(dir), enabled: false },
    });
    manager.store.updateGroup(1, { enabled: true });
    try {
      const first = manager.observeGroupMessage({
        groupId: 1, userId: 10, messageId: 'forward-first', time: 1, isCommand: false,
        message: [{ type: 'forward', data: { id: 'slow-forward' } }],
      });
      const second = manager.observeGroupMessage({
        groupId: 1, userId: 20, messageId: 'plain-second', time: 2, isCommand: false, message: '后到的普通消息',
      });
      await Promise.resolve();
      expect(manager.store.getRecentMessages(1, 10)).toHaveLength(0);

      releaseForward();
      await Promise.all([first, second]);
      const rows = manager.store.getRecentMessages(1, 10);
      expect(rows).toHaveLength(2);
      expect(rows[0].content).toContain('转发正文');
      expect(rows[1].content).toBe('后到的普通消息');
    } finally {
      releaseForward();
      await manager.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
      if (previousDataDir === undefined) delete process.env.CHAT_DATA_DIR;
      else process.env.CHAT_DATA_DIR = previousDataDir;
    }
  });
});
