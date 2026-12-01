import { createHash } from 'crypto';
import { readFileSync, realpathSync, statSync } from 'fs';
import { isAbsolute, relative, resolve } from 'path';
import type { Database } from 'bun:sqlite';
import { ImageLibrary } from '../knowledge/images/ImageLibrary';
import type { ImageEntry } from '../knowledge/images/ImageLibrary';
import type { KeeperImage, KeeperState } from './types';

export function moduleImageIds(db:Database,moduleId:string):string[] {
  const filenames=db.query<{filename:string},[string]>("SELECT filename FROM scenario_module_files WHERE module_id=? AND file_type='document' AND import_status='done'").all(moduleId).map(f=>resolve(f.filename));
  const raw=JSON.parse(readFileSync('data/knowledge/manifest.json','utf8'));
  const manifest=(Array.isArray(raw)?raw:raw.files) as Array<{id:string;sourcePath?:string}>;
  const fileIds=new Set(manifest.filter(e=>e.sourcePath&&filenames.includes(resolve(e.sourcePath))).map(e=>e.id));
  return new ImageLibrary().getAll().filter(image=>image.playerVisible&&image.sourceFileId&&fileIds.has(image.sourceFileId)).map(image=>image.id);
}
export function handoutDirectory(state:KeeperState) {
  const library=new ImageLibrary();
  return (state.imageIds??[]).flatMap(id=>{
    const image=library.getById(id);return image?.playerVisible?[{id,caption:image.caption,sourceFileId:image.sourceFileId}]:[];
  });
}
interface HandoutAssets {getImage:(id:string)=>ImageEntry|undefined;imagesRoot:string;resolvePath:(relativePath:string)=>string}
export function resolveHandout(state:KeeperState,id:string,caption:string,assets?:HandoutAssets):KeeperImage {
  if(!/^img-[a-f0-9]{6}$/.test(id)||!state.imageIds?.includes(id))throw new Error('这张图片不属于本团已批准的玩家手册');
  const image=assets?assets.getImage(id):new ImageLibrary().getById(id);
  if(!image?.playerVisible||!image.sourceFileId)throw new Error('图片未获公开许可或许可已撤回');
  const path=realpathSync(assets?assets.resolvePath(image.relativePath):ImageLibrary.absPath(image.relativePath));const root=realpathSync(assets?.imagesRoot??resolve('data/knowledge/images'));
  const rel=relative(root,path);if(rel.startsWith('..')||isAbsolute(rel))throw new Error('手册图片路径越界');
  if(/[\[\],\r\n]/.test(path))throw new Error('手册路径含不安全的传输分隔字符');
  const size=statSync(path).size;if(!size||size>10*1024*1024)throw new Error('手册图片为空或超过10MiB');
  const bytes=readFileSync(path);
  const header=bytes.subarray(0,12);
  const isImage=header.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||header[0]===255&&header[1]===216||header.subarray(0,4).toString()==='GIF8'||header.subarray(0,4).toString()==='RIFF'&&header.subarray(8,12).toString()==='WEBP';
  if(!isImage)throw new Error('手册文件不是受支持的图片');
  return {id,caption,absPath:path,sha256:createHash('sha256').update(bytes).digest('hex'),sourceFileId:image.sourceFileId};
}
export function verifyHandout(state:KeeperState,image:KeeperImage):void {
  const current=resolveHandout(state,image.id,image.caption);
  if(current.absPath!==image.absPath||current.sha256!==image.sha256||current.sourceFileId!==image.sourceFileId)throw new Error('手册图片在裁定后已改变，暂不发送');
}
