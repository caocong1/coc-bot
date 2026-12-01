import { expect, test } from 'bun:test';
import sharp from 'sharp';
import { randomBytes, createHash } from 'crypto';
import { prepareImageForModel, modelImageContent, MAX_IMAGE_VIEW_BYTES, MAX_IMAGE_PIXELS, type ImageBytes } from '../../src/chat/ChatImage';
import { MAX_CONTROL_MESSAGE_BYTES } from '../../src/chat/harness/WorkerLimits';
import { transportImage } from './fixtures/transport-image';

const source = (data: Uint8Array, mimeType = 'image/png'): ImageBytes => ({ data, mimeType, ext: mimeType === 'image/jpeg' ? 'jpg' : 'png' });
const solid = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: '#145ac8' } }).png().toBuffer();

test('普通小图保持字节，原图摘要与视图范围可追溯', async () => {
  const bytes = transportImage(16);
  const image = await prepareImageForModel(source(bytes));
  expect(Buffer.from(image.data).equals(bytes)).toBe(true);
  expect(image.views).toHaveLength(1);
  expect(image.preparation!.sourceSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(image.views![0].region).toEqual({ left: 0, top: 0, width: 16, height: 16 });
});

test('高分辨率整图预览不拉伸，不自动推断照片或文字语义', async () => {
  const image = await prepareImageForModel(source(await solid(3000, 2000)));
  expect(image.views).toHaveLength(1);
  expect(image.views![0].width).toBe(2048);
  expect(image.views![0].height).toBe(1365);
  expect(image.preparation!.sourceWidth).toBe(3000);
  expect(image.preparation!.nextTile).toBe(0);
});

test('长图自动分块并分页，覆盖首尾且相邻块至少重叠128像素', async () => {
  const bytes = await solid(600, 9000);
  const first = await prepareImageForModel(source(bytes));
  expect(first.views).toHaveLength(5);
  expect(first.views![0].kind).toBe('overview');
  expect(first.preparation!.nextTile).toBe(4);
  const second = await prepareImageForModel(source(bytes), { mode: 'tiles', tileStart: 4 });
  expect(second.preparation!.nextTile).toBeNull();
  const pieces = [...first.views!, ...second.views!].filter((view) => view.kind === 'tile');
  expect(pieces).toHaveLength(first.preparation!.totalTiles);
  expect(pieces[0].region.top).toBe(0);
  expect(pieces.at(-1)!.region.top + pieces.at(-1)!.region.height).toBe(9000);
  for (let index = 1; index < pieces.length; index++) {
    const a = pieces[index - 1].region, b = pieces[index].region;
    expect(a.top + a.height - b.top).toBeGreaterThanOrEqual(128);
    expect(b.top).toBeGreaterThan(a.top);
    expect(pieces[index].height).toBe(b.height);
  }
  for (const view of pieces) expect(view.data.byteLength).toBeLessThanOrEqual(MAX_IMAGE_VIEW_BYTES);
  const wire = JSON.stringify({ content: modelImageContent(first, '本群图片 img-12345678') });
  expect(Buffer.byteLength(wire)).toBeLessThan(MAX_CONTROL_MESSAGE_BYTES);
  expect(wire).toContain('未提供的局部不算看过');
});

test('宽图按行列覆盖，overview模式不提前展开细节', async () => {
  const bytes = await solid(5000, 600);
  const overview = await prepareImageForModel(source(bytes), { mode: 'overview' });
  expect(overview.views).toHaveLength(1);
  const details = await prepareImageForModel(source(bytes), { mode: 'tiles' });
  const pieces = details.views!.filter((view) => view.kind === 'tile');
  expect(pieces[0].region.left).toBe(0);
  expect(pieces.at(-1)!.region.left + pieces.at(-1)!.region.width).toBe(5000);
  expect(pieces.every((view) => view.region.top === 0)).toBe(true);
});

test('局部裁切保留真实像素和透明度，不修改原始输入', async () => {
  const bytes = await sharp({ create: { width: 800, height: 2400, channels: 4, background: '#00000000' } })
    .composite([{ input: { create: { width: 200, height: 200, channels: 4, background: '#ff0000ff' } }, left: 300, top: 2000 }]).png().toBuffer();
  const hash = createHash('sha256').update(bytes).digest('hex');
  const region = { left: 250, top: 1950, width: 300, height: 300 };
  const image = await prepareImageForModel(source(bytes), { region });
  expect(image.views).toHaveLength(1);
  expect(image.views![0].kind).toBe('crop');
  expect(image.views![0].region).toEqual(region);
  const { data, info } = await sharp(image.data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(info.width).toBe(300);
  expect(Array.from(data.subarray(0, 4))).toEqual([0, 0, 0, 0]);
  const center = (150 * 300 + 150) * 4;
  expect(Array.from(data.subarray(center, center + 4))).toEqual([255, 0, 0, 255]);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(hash);
});

test('EXIF旋转后的原图坐标用于裁切，横竖不会反用', async () => {
  const bytes = await sharp({ create: { width: 300, height: 100, channels: 3, background: '#00ff00' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const image = await prepareImageForModel(source(bytes, 'image/jpeg'), { region: { left: 0, top: 200, width: 100, height: 100 } });
  expect(image.preparation!.sourceWidth).toBe(100);
  expect(image.preparation!.sourceHeight).toBe(300);
  expect(image.views![0].width).toBe(100);
  expect(image.views![0].height).toBe(100);
});

test('高熵大图在画质/尺寸阶梯内满足预算，保留原图摘要', async () => {
  const bytes = await sharp(randomBytes(1000 * 1000 * 3), { raw: { width: 1000, height: 1000, channels: 3 } }).png().toBuffer();
  const image = await prepareImageForModel(source(bytes), { maxViewBytes: 128 * 1024 });
  expect(image.data.byteLength).toBeLessThanOrEqual(128 * 1024);
  expect(image.mimeType).toBe('image/webp');
  expect(image.preparation!.sourceSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(image.views![0].width).toBeLessThanOrEqual(1000);
});

test('动态图明确只取首帧，帧高不会误当作长图', async () => {
  const first = await solid(40, 20);
  const second = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const gif = await sharp([first, second], { join: { animated: true } }).gif({ delay: [100, 100], loop: 0 }).toBuffer();
  const image = await prepareImageForModel({ data: gif, mimeType: 'image/gif', ext: 'gif' });
  expect(image.preparation!.firstFrameOnly).toBe(true);
  expect(image.preparation!.sourceHeight).toBe(20);
  expect(image.views).toHaveLength(1);
  const { data } = await sharp(image.data).raw().toBuffer({ resolveWithObject: true });
  expect(Array.from(data.subarray(0, 3))).toEqual([20, 90, 200]);
});

test('拒绝像素炸弹、损坏编码、越界区域、非法分页与已取消操作', async () => {
  const bytes = await solid(100, 100);
  for (const region of [{ left: -1, top: 0, width: 10, height: 10 }, { left: 0, top: 0, width: 0, height: 10 },
    { left: 90, top: 90, width: 20, height: 20 }, { left: 0.5, top: 0, width: 10, height: 10 }]) {
    await expect(prepareImageForModel(source(bytes), { region })).rejects.toThrow('region');
  }
  await expect(prepareImageForModel(source(bytes), { mode: 'tiles', tileStart: 100 })).rejects.toThrow('tile_start');
  await expect(prepareImageForModel(source(bytes), { mode: 'overview', tileStart: 1 })).rejects.toThrow('tile_start');
  await expect(prepareImageForModel(source(Buffer.from('<html>not an image</html>')))).rejects.toThrow();
  const bomb = await sharp({ create: { width: 8000, height: 8000, channels: 3, background: 'white' } }).png().toBuffer();
  expect(8000 ** 2).toBeGreaterThan(MAX_IMAGE_PIXELS);
  await expect(prepareImageForModel(source(bomb))).rejects.toThrow('pixel limit');
  const controller = new AbortController(); controller.abort(new Error('轮次取消'));
  await expect(prepareImageForModel(source(bytes), {}, controller.signal)).rejects.toThrow('轮次取消');
});
