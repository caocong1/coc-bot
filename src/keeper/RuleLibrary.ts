import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { resolve, relative, isAbsolute } from 'path';
import { createHash } from 'crypto';
import type { SourceBlock } from './types';

interface Passage {source:SourceBlock;tokens:Map<string,number>;length:number}
function tokens(text:string):string[] {
  const result:string[]=[];
  for(const part of text.toLowerCase().match(/[a-z0-9_]+|[\p{Script=Han}]+/gu)??[]) {
    if(/^[a-z0-9_]+$/.test(part)){if(part.length>1)result.push(part);continue;}
    if(part.length<=4)result.push(part);
    for(let n=2;n<=3;n++)for(let i=0;i+n<=part.length;i++)result.push(part.slice(i,i+n));
  }
  return result;
}
/** Local lexical rule retrieval also works before the legacy vector index is built.
 * Only explicitly tagged imported rulebooks are eligible, never scenario files. */
export class KeeperRuleLibrary {
  private passages:Passage[]=[];private frequency=new Map<string,number>();private loadedAt=0;private stamp=0;private average=1;
  constructor(private root=resolve('data/knowledge')){}
  private inside(path:string,directory:string):string {const absolute=realpathSync(path),rel=relative(realpathSync(directory),absolute);if(rel.startsWith('..')||isAbsolute(rel))throw Error('规则分块路径越界');return absolute;}
  private load():void {
    const manifestPath=resolve(this.root,'manifest.json');if(!existsSync(manifestPath))return;
    const stamp=statSync(manifestPath).mtimeMs;if(this.loadedAt&&Date.now()-this.loadedAt<60_000&&stamp===this.stamp)return;
    const parsed=JSON.parse(readFileSync(manifestPath,'utf8')),files=Array.isArray(parsed)?parsed:parsed.files;if(!Array.isArray(files))throw Error('规则清单格式错误');
    const passages:Passage[]=[],frequency=new Map<string,number>();let chars=0;
    for(const entry of files) {
      if(typeof entry.sourceRelativePath!=='string'||!/^\[规则书\]|^【规则书】/.test(entry.sourceRelativePath)||typeof entry.chunkPath!=='string')continue;
      const path=this.inside(resolve(entry.chunkPath),resolve(this.root,'chunks'));
      const chunks=JSON.parse(readFileSync(path,'utf8'));if(!Array.isArray(chunks))throw Error('规则分块格式错误');
      for(const chunk of chunks) {
        if(typeof chunk.content!=='string'||typeof chunk.id!=='string')throw Error('规则分块内容错误');
        chars+=chunk.content.length;if(chars>5_000_000||passages.length>=20_000)throw Error('规则库超过本地检索预算，未截断');
        const words=tokens(chunk.content),counts=new Map<string,number>();for(const word of words)counts.set(word,(counts.get(word)??0)+1);
        for(const word of counts.keys())frequency.set(word,(frequency.get(word)??0)+1);
        const id=`rule-${createHash('sha256').update(entry.sourceRelativePath+'\0'+chunk.id+'\0'+chunk.content).digest('hex').slice(0,16)}`;
        passages.push({source:{id,document:`${entry.sourceRelativePath}${Number.isInteger(chunk.pageNumber)?` PDF p.${chunk.pageNumber}`:''} · ${chunk.id}`,text:chunk.content},tokens:counts,length:words.length});
      }
    }
    this.passages=passages;this.frequency=frequency;this.average=passages.reduce((n,p)=>n+p.length,0)/Math.max(1,passages.length);this.loadedAt=Date.now();this.stamp=stamp;
  }
  retrieve(query:string,limit=3):SourceBlock[] {
    this.load();const terms=new Set(tokens(query)),n=this.passages.length;if(!n||!terms.size)return [];
    return this.passages.map(p=>{let score=0;for(const term of terms){const tf=p.tokens.get(term)??0;if(!tf)continue;const df=this.frequency.get(term)??0,idf=Math.log(1+(n-df+.5)/(df+.5));score+=idf*(tf*2.2)/(tf+1.2*(.25+.75*p.length/this.average));}return {p,score};}).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.p.source.id.localeCompare(b.p.source.id)).slice(0,Math.max(1,Math.min(6,limit))).map(r=>r.p.source);
  }
}
