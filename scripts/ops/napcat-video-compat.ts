import { createHash } from 'crypto';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';

/** NTV2COMPAT字段1是重复文件条目，subType=0为主视频、100为缩略图。 */
export function normalizeNapCatVideoHandle(handle: string): { fileUUID: string; storeId: number; subType: number } {
  if (!handle.startsWith('NTV2COMPAT.')) return { fileUUID: handle, storeId: 1, subType: 0 };
  const encoded = handle.slice('NTV2COMPAT.'.length);
  if (!encoded || encoded.length > 16_384 || encoded.replace(/=+$/, '').length % 4 === 1 || !/^[A-Za-z0-9_+/-]+={0,2}$/.test(encoded)) throw new Error('NTV2COMPAT 视频句柄编码无效');
  function fields(bytes: Uint8Array): Map<number, Array<bigint | Uint8Array>> {
    const result = new Map<number, Array<bigint | Uint8Array>>();
    let offset = 0;
    const varint = () => {
      let value = 0n;
      for (let shift = 0n; shift < 70n; shift += 7n) {
        if (offset >= bytes.length) throw new Error('NTV2COMPAT 视频句柄被截断');
        const byte = bytes[offset++]!;
        value |= BigInt(byte & 127) << shift;
        if (!(byte & 128)) return value;
      }
      throw new Error('NTV2COMPAT 视频句柄varint越界');
    };
    while (offset < bytes.length) {
      const tag = Number(varint()), number = tag >>> 3, wire = tag & 7;
      if (!number || !Number.isSafeInteger(tag) || tag > 0xffffffff) throw new Error('NTV2COMPAT 视频句柄字段无效');
      let value: bigint | Uint8Array;
      if (wire === 0) value = varint();
      else if (wire === 2 || wire === 1 || wire === 5) {
        const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4;
        if (!Number.isSafeInteger(size) || size < 0 || offset + size > bytes.length) throw new Error('NTV2COMPAT 视频句柄长度无效');
        value = bytes.subarray(offset, offset + size); offset += size;
      } else throw new Error('NTV2COMPAT 视频句柄wire type无效');
      const values = result.get(number) ?? []; values.push(value); result.set(number, values);
    }
    return result;
  }
  const wrapper = fields(Buffer.from(encoded, 'base64'));
  const one = (record: Map<number, Array<bigint | Uint8Array>>, number: number) => {
    const values = record.get(number);
    if (values && values.length !== 1) throw new Error('NTV2COMPAT 主视频字段重复');
    return values?.[0];
  };
  const mains: Array<Map<number, Array<bigint | Uint8Array>>> = [];
  for (const entry of wrapper.get(1) ?? []) {
    if (typeof entry === 'bigint') throw new Error('NTV2COMPAT 文件条目类型无效');
    const record = fields(entry), subtype = one(record, 2) ?? 0n;
    if (typeof subtype !== 'bigint') throw new Error('NTV2COMPAT 文件类型无效');
    if (subtype === 0n) mains.push(record);
  }
  if (mains.length !== 1) throw new Error('NTV2COMPAT 缺少唯一主视频，不能用缩略图替代');
  const main = mains[0]!;
  const id = one(main, 3), storeId = one(main, 1) ?? 1n, subType = one(main, 2) ?? 0n;
  if (!id || typeof id === 'bigint' || !id.length || typeof storeId !== 'bigint' || storeId < 1n || storeId > 0xffffffffn
    || typeof subType !== 'bigint' || subType !== 0n) throw new Error('NTV2COMPAT 主视频信息无效或指向缩略图');
  const fileUUID = new TextDecoder('utf-8', { fatal: true }).decode(id);
  if (!/^[A-Za-z0-9_+/-]+={0,2}$/.test(fileUUID)) throw new Error('NTV2COMPAT 内层文件ID无效');
  return { fileUUID, storeId: Number(storeId), subType: 0 };
}

const PATCH_MARKER = '// coc-bot: NTV2COMPAT main-video fix v3';
export function patchNapCatVideoCompat(source: string): string {
  const previousMarker = ['// coc-bot: NTV2COMPAT main-video fix v1', '// coc-bot: NTV2COMPAT main-video fix v2'].find((marker) => source.includes(marker));
  if (previousMarker) {
    const start = source.indexOf(previousMarker), end = source.indexOf('class NTQQFileApi {', start);
    if (end < 0 || !source.includes('const compatibleVideo = normalizeNapCatVideoHandle(fileUUID);')) throw new Error('Incomplete previous NapCat video patch');
    return source.slice(0, start) + `${PATCH_MARKER}\n${normalizeNapCatVideoHandle.toString()}\n\n` + source.slice(end);
  }
  if (source.includes(PATCH_MARKER)) {
    if (!source.includes('const compatibleVideo = normalizeNapCatVideoHandle(fileUUID);')) throw new Error('Incomplete existing NapCat video patch');
    return source;
  }
  const start = source.indexOf('  async getVideoUrlPacket(peer, fileUUID, timeout =');
  const end = source.indexOf('  async copyFile(', start);
  if (start < 0 || end < 0) throw new Error('Unsupported NapCat video method layout; no changes');
  let method = source.slice(start, end);
  const decode = 'const appid = new NapProtoMsg(FileId).decode(Buffer.from(fileUUID.replaceAll("-", "+").replaceAll("_", "/"), "base64")).appid;';
  if (method.split(decode).length !== 2 || method.split('storeId: 1,').length !== 3 || method.split('subType: 0').length !== 3) {
    throw new Error('Unsupported NapCat video method content; no changes');
  }
  method = method.replace(decode, `const compatibleVideo = normalizeNapCatVideoHandle(fileUUID);\n      fileUUID = compatibleVideo.fileUUID;\n      ${decode}`)
    .replaceAll('storeId: 1,', 'storeId: compatibleVideo.storeId,').replaceAll('subType: 0', 'subType: compatibleVideo.subType');
  let patched = source.slice(0, start) + method + source.slice(end);
  const anchor = 'class NTQQFileApi {';
  if (patched.split(anchor).length !== 2) throw new Error('Unsupported NapCat class layout; no changes');
  patched = patched.replace(anchor, `${PATCH_MARKER}\n${normalizeNapCatVideoHandle.toString()}\n\n${anchor}`);
  // 转发记录的peerUid可能是合成值，下载使用已关联的原始会话。
  const packetCall = 'return await this.core.apis.FileApi.getVideoUrlPacket(msg.peerUid, element.fileUuid, 1500);';
  if (patched.split(packetCall).length !== 2) throw new Error('Unsupported NapCat video converter layout; no changes');
  return patched.replace(packetCall, 'return await this.core.apis.FileApi.getVideoUrlPacket(msg.parentMsgPeer?.peerUid || msg.peerUid, element.fileUuid, 1500);');
}

if (import.meta.main) {
  const args = process.argv.slice(2), apply = args.includes('--apply');
  const target = resolve(args.find((arg) => !arg.startsWith('--')) || '');
  if (!args.some((arg) => !arg.startsWith('--')) || !target.endsWith('napcat.mjs')) throw new Error('Usage: bun run scripts/ops/napcat-video-compat.ts <napcat.mjs> [--apply]');
  const source = readFileSync(target, 'utf8'), patched = patchNapCatVideoCompat(source);
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  const before = sha256(source), after = sha256(patched);
  const backup = `${target}.coc-video-compat-${before.slice(0, 12)}.bak`;
  if (apply && before !== after) {
    if (existsSync(backup)) { if (sha256(readFileSync(backup, 'utf8')) !== before) throw new Error('Backup content mismatch'); }
    else writeFileSync(backup, source, { flag: 'wx' });
    writeFileSync(target, patched);
    if (sha256(readFileSync(target, 'utf8')) !== after) throw new Error('Written patch hash mismatch');
  }
  console.log(JSON.stringify({ target, applied: apply, changed: before !== after, before, after, backup: apply ? backup : undefined }));
}
