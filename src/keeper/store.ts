import { createHash, createHmac, randomBytes } from 'crypto';
import { needsWorldTurn, worldInput } from './aftermath';
import type { Database } from 'bun:sqlite';
import type { KeeperDraft, KeeperInput, KeeperState, KeeperTurn, ScenarioPack, ToolReceipt, SourceBlock } from './types';
import { canonical } from './validation';
import { scenarioHash, validateScenario } from './scenario';
import { scenesFor } from './reducer';
import type { WorldEvent } from './world/types';
import {migrateWaitingSchema} from './WaitingStore';

export function migrateKeeperSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS keeper_scenarios (
      hash TEXT PRIMARY KEY, source_key TEXT, pack_json TEXT NOT NULL,
      warnings_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_keeper_source ON keeper_scenarios(source_key);
    CREATE TABLE IF NOT EXISTS keeper_rule_sources (
      session_id TEXT NOT NULL, id TEXT NOT NULL, source_json TEXT NOT NULL,
      PRIMARY KEY(session_id,id)
    );
    CREATE TABLE IF NOT EXISTS keeper_sessions (
      id TEXT PRIMARY KEY, group_id INTEGER NOT NULL, status TEXT NOT NULL,
      version INTEGER NOT NULL, state_json TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_keeper_active_group ON keeper_sessions(group_id)
      WHERE status IN ('running','paused');
    CREATE TABLE IF NOT EXISTS keeper_turns (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, base_version INTEGER NOT NULL,
      input_json TEXT NOT NULL, status TEXT NOT NULL, error TEXT, output_json TEXT,
      delivered_json TEXT NOT NULL DEFAULT '[]', trace_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(session_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_keeper_turns_session ON keeper_turns(session_id,created_at);
    CREATE TABLE IF NOT EXISTS keeper_receipts (
      turn_id TEXT NOT NULL, key TEXT NOT NULL, args_hash TEXT NOT NULL,
      receipt_json TEXT NOT NULL, PRIMARY KEY(turn_id,key)
    );
    CREATE TABLE IF NOT EXISTS keeper_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      version INTEGER NOT NULL, turn_id TEXT, type TEXT NOT NULL,
      payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(session_id,version)
    );
    CREATE TABLE IF NOT EXISTS keeper_world_events (
      session_id TEXT NOT NULL,event_id TEXT NOT NULL,revision INTEGER NOT NULL,
      at_second INTEGER NOT NULL,event_json TEXT NOT NULL,turn_id TEXT NOT NULL,
      PRIMARY KEY(session_id,event_id),UNIQUE(session_id,revision)
    );
  `);
  migrateWaitingSchema(db);
}

type Row = {id:string;session_id:string;base_version:number;input_json:string;status:KeeperTurn['status'];error:string|null;output_json:string|null;delivered_json:string};
function turnFrom(row: Row): KeeperTurn {
  return {id:row.id,sessionId:row.session_id,baseVersion:row.base_version,input:JSON.parse(row.input_json),status:row.status,error:row.error,output:row.output_json?JSON.parse(row.output_json):null,delivered:JSON.parse(row.delivered_json)};
}

export class KeeperStore {
  constructor(readonly db: Database) { migrateKeeperSchema(db); }
  putPack(pack: ScenarioPack, warnings: string[] = [], sourceKey: string | null = null): string {
    pack=validateScenario(pack).pack;
    const hash=scenarioHash(pack);
    this.db.run('INSERT OR IGNORE INTO keeper_scenarios VALUES (?,?,?,?,?)',[hash,sourceKey,JSON.stringify(pack),JSON.stringify(warnings),new Date().toISOString()]);
    return hash;
  }
  cachedPack(sourceKey: string): ScenarioPack | null {
    const row=this.db.query<{pack_json:string},[string]>('SELECT pack_json FROM keeper_scenarios WHERE source_key=? ORDER BY created_at DESC LIMIT 1').get(sourceKey);
    return row?validateScenario(JSON.parse(row.pack_json)).pack:null;
  }
  ruleSources(sessionId:string):SourceBlock[] {
    return this.db.query<{source_json:string},[string]>('SELECT source_json FROM keeper_rule_sources WHERE session_id=? ORDER BY rowid').all(sessionId).map(r=>JSON.parse(r.source_json));
  }
  putRuleSource(sessionId:string,source:Omit<SourceBlock,'id'>):SourceBlock {
    if(source.text.length>8000)throw new Error('规则条目超出单次读取预算，未截断');
    const id=`rule-${createHash('sha256').update(JSON.stringify(source)).digest('hex').slice(0,20)}`;
    const block={...source,id};
    this.db.run('INSERT OR IGNORE INTO keeper_rule_sources VALUES (?,?,?)',[sessionId,id,JSON.stringify(block)]);return block;
  }
  pack(hash: string): ScenarioPack {
    const row=this.db.query<{pack_json:string},[string]>('SELECT pack_json FROM keeper_scenarios WHERE hash=?').get(hash);
    if(!row)throw new Error('剧本包不存在');
    const pack=validateScenario(JSON.parse(row.pack_json)).pack;
    if(scenarioHash(pack)!==hash)throw new Error('剧本包校验失败');
    return pack;
  }
  state(id: string): KeeperState | null {
    const row=this.db.query<{state_json:string},[string]>('SELECT state_json FROM keeper_sessions WHERE id=?').get(id);
    return row?JSON.parse(row.state_json):null;
  }
  active(groupId: number): KeeperState | null {
    const row=this.db.query<{state_json:string},[number]>("SELECT state_json FROM keeper_sessions WHERE group_id=? AND status IN ('running','paused') LIMIT 1").get(groupId);
    return row?JSON.parse(row.state_json):null;
  }
  running(): KeeperState[] {
    return this.db.query<{state_json:string},[]>("SELECT state_json FROM keeper_sessions WHERE status='running'").all().map(r=>JSON.parse(r.state_json));
  }
  create(state: KeeperState): void {
    this.db.transaction(()=>{
      const conflict=this.db.query<{id:string},[number]>("SELECT id FROM kp_sessions WHERE group_id=? AND status IN ('running','paused') LIMIT 1").get(state.groupId);
      if(conflict)throw new Error('本群已有进行中或暂停的团；请继续或结束原团');
      const now=new Date().toISOString();
      this.db.run('INSERT INTO keeper_sessions VALUES (?,?,?,?,?,?)',[state.id,state.groupId,state.status,state.version,JSON.stringify(state),now]);
      this.db.run("INSERT INTO kp_sessions (id,campaign_id,group_id,kp_template_id,status,started_at,created_at,updated_at) VALUES (?,?,?,'keeper-harness',?,?,?,?)",[state.id,state.id,state.groupId,state.status,now,now,now]);
      for(const pc of state.players)this.db.run('INSERT INTO kp_session_players VALUES (?,?,?)',[state.id,pc.userId,now]);
      if(state.roomId)this.db.run("UPDATE campaign_rooms SET kp_session_id=?,status='running',updated_at=? WHERE id=?",[state.id,now,state.roomId]);
      this.db.run('INSERT INTO keeper_events (session_id,version,type,payload_json,created_at) VALUES (?,0,\'created\',?,?)',[state.id,JSON.stringify(state),now]);
    })();
  }
  changeStatus(state: KeeperState, status: KeeperState['status']): KeeperState {
    const next={...state,status,version:state.version+1};
    this.db.transaction(()=>{
      this.writeState(next,state.version);
      this.db.run('INSERT INTO keeper_events(session_id,version,type,payload_json,created_at) VALUES (?,?,\'status\',?,?)',[state.id,next.version,JSON.stringify(next),new Date().toISOString()]);
    })();
    return next;
  }
  endRoom(roomId:string):number|null {
    const room=this.db.query<{kp_session_id:string|null},[string]>('SELECT kp_session_id FROM campaign_rooms WHERE id=?').get(roomId);
    const state=room?.kp_session_id?this.state(room.kp_session_id):null;
    if(!state||state.status==='ended')return null;
    this.changeStatus(state,'ended');return state.groupId;
  }
  private writeState(state: KeeperState, expected: number): void {
    const now=new Date().toISOString();
    const result=this.db.run('UPDATE keeper_sessions SET status=?,version=?,state_json=?,updated_at=? WHERE id=? AND version=?',[state.status,state.version,JSON.stringify(state),now,state.id,expected]);
    if(result.changes!==1)throw new Error('回合版本已变化，未提交');
    this.db.run('UPDATE kp_sessions SET status=?,updated_at=?,ended_at=?,ingame_time=? WHERE id=?',[state.status,now,state.status==='ended'?now:null,`已过 ${state.elapsedMinutes} 分钟`,state.id]);
    if(state.roomId)this.db.run('UPDATE campaign_rooms SET status=?,updated_at=? WHERE id=?',[state.status,now,state.roomId]);
  }
  newTurn(state: KeeperState, input: KeeperInput, queued=false): KeeperTurn {
    const existing=this.turn(input.id);
    if(existing) {
      if(existing.sessionId!==state.id || canonical({...existing.input,createdAt:''})!==canonical({...input,createdAt:''}))throw new Error('重复输入 ID 与原输入不一致');
      return existing;
    }
    const now=new Date().toISOString();
    this.db.run('INSERT INTO keeper_turns(id,session_id,base_version,input_json,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',[input.id,state.id,state.version,JSON.stringify(input),queued?'queued':'pending',now,now]);
    return this.turn(input.id)!;
  }
  turn(id: string): KeeperTurn | null {
    const row=this.db.query<Row,[string]>('SELECT * FROM keeper_turns WHERE id=?').get(id); return row?turnFrom(row):null;
  }
  queued(sessionId:string):KeeperTurn[] {
    return this.db.query<Row,[string]>("SELECT * FROM keeper_turns WHERE session_id=? AND status='queued' ORDER BY rowid").all(sessionId).map(turnFrom);
  }
  activate(turn:KeeperTurn,state:KeeperState):KeeperTurn {
    if(turn.status!=='queued')return turn;
    this.db.run("UPDATE keeper_turns SET status='pending',base_version=? WHERE id=? AND status='queued'",[state.version,turn.id]);
    return this.turn(turn.id)!;
  }
  blocked(sessionId: string): KeeperTurn | null {
    const row=this.db.query<Row,[string]>("SELECT * FROM keeper_turns WHERE session_id=? AND status IN ('pending','failed') ORDER BY rowid LIMIT 1").get(sessionId);
    return row?turnFrom(row):null;
  }
  undelivered(sessionId: string): KeeperTurn[] {
    return this.db.query<Row,[string]>("SELECT * FROM keeper_turns WHERE session_id=? AND status='committed' ORDER BY rowid").all(sessionId).map(turnFrom).filter(t=>!!t.output&&this.deliveryKeys(t.output).some(k=>!t.delivered.includes(k)));
  }
  rebaseAfterStatusChange(sessionId:string):void {
    const pending=this.blocked(sessionId);const state=this.state(sessionId);
    if(!pending||!state||pending.baseVersion===state.version)return;
    const changes=this.db.query<{type:string},[string,number]>('SELECT type FROM keeper_events WHERE session_id=? AND version>?').all(sessionId,pending.baseVersion);
    if(changes.some(e=>e.type!=='status'))throw new Error('待定回合之后世界已改变，不能自动重放');
    this.db.run('UPDATE keeper_turns SET base_version=? WHERE id=?',[state.version,pending.id]);
  }
  join(state:KeeperState,player:KeeperState['players'][number]):KeeperState {
    if(this.blocked(state.id))throw new Error('请先完成待定回合再加入');
    const next=structuredClone(state);next.players.push(player);next.version++;
    this.db.transaction(()=>{
      this.writeState(next,state.version);
      this.db.run('INSERT INTO kp_session_players VALUES (?,?,?)',[state.id,player.userId,new Date().toISOString()]);
      this.db.run("INSERT INTO keeper_events(session_id,version,type,payload_json,created_at) VALUES (?,?,'joined',?,?)",[state.id,next.version,JSON.stringify(next),new Date().toISOString()]);
    })();
    return next;
  }
  deliveryKeys(output: KeeperDraft): string[] {
    return [...(output.publicText?['public']:[]),...(output.images??[]).map((_,i)=>`image:${i}`),...output.privateTexts.map((_,i)=>`private:${i}`)];
  }
  acknowledge(turnId: string, key: string): void {
    this.db.transaction(()=>{
      const turn=this.turn(turnId);
      if(!turn?.output || !this.deliveryKeys(turn.output).includes(key))throw new Error('交付回执不存在');
      this.db.run('UPDATE keeper_turns SET delivered_json=?,updated_at=? WHERE id=?',[JSON.stringify([...new Set([...turn.delivered,key])]),new Date().toISOString(),turnId]);
    })();
  }
  receipts(turnId: string): ToolReceipt[] {
    return this.db.query<{receipt_json:string},[string]>('SELECT receipt_json FROM keeper_receipts WHERE turn_id=? ORDER BY rowid').all(turnId).map(r=>JSON.parse(r.receipt_json));
  }
  recentSourceReads(sessionId:string):string[] {
    const rows=this.db.query<{trace_json:string},[string]>("SELECT trace_json FROM keeper_turns WHERE session_id=? AND status='committed' ORDER BY rowid DESC LIMIT 8").all(sessionId);
    const ids:string[]=[];
    for(const row of rows)for(const entry of (JSON.parse(row.trace_json) as Array<{phase?:string;sourceIds?:string[]}>).reverse())if(entry.phase==='source-read')for(const id of [...entry.sourceIds??[]].reverse())if(!ids.includes(id))ids.push(id);
    return ids;
  }
  recentReceipts(sessionId:string,limit=8):Array<{turnId:string;receipt:ToolReceipt}> {
    return this.db.query<{turn_id:string;receipt_json:string},[string,number]>("SELECT r.turn_id,r.receipt_json FROM keeper_receipts r JOIN keeper_turns t ON t.id=r.turn_id WHERE t.session_id=? AND t.status='committed' AND json_extract(r.receipt_json,'$.tool')!='prepare_action' ORDER BY t.rowid DESC,r.rowid DESC LIMIT ?").all(sessionId,Math.max(1,Math.min(20,limit))).reverse().map(r=>({turnId:r.turn_id,receipt:JSON.parse(r.receipt_json)}));
  }
  approvedPlan(turnId:string):{plan:unknown;audit:unknown}|null {
    this.db.run('CREATE TABLE IF NOT EXISTS keeper_plans (turn_id TEXT PRIMARY KEY, base_version INTEGER NOT NULL, plan_json TEXT NOT NULL, audit_json TEXT NOT NULL)');
    const row=this.db.query<{base_version:number;plan_json:string;audit_json:string},[string]>('SELECT * FROM keeper_plans WHERE turn_id=?').get(turnId);
    if(!row)return null;
    if(this.turn(turnId)?.baseVersion!==row.base_version) {
      const turn=this.turn(turnId),state=turn?this.state(turn.sessionId):null,audit=JSON.parse(row.audit_json);
      if(!state||audit.baseStateHash!==createHash('sha256').update(canonical({...state,status:'running',version:0})).digest('hex'))throw new Error('获批计划的世界事实已改变，不能执行旧裁定');
    }
    return {plan:JSON.parse(row.plan_json),audit:JSON.parse(row.audit_json)};
  }
  candidatePlan(turnId:string):unknown|null {
    this.db.run('CREATE TABLE IF NOT EXISTS keeper_candidates (turn_id TEXT PRIMARY KEY, state_hash TEXT NOT NULL, plan_json TEXT NOT NULL)');
    const row=this.db.query<{state_hash:string;plan_json:string},[string]>('SELECT * FROM keeper_candidates WHERE turn_id=?').get(turnId);
    if(!row)return null;const turn=this.turn(turnId),state=turn?this.state(turn.sessionId):null;
    if(!state||row.state_hash!==createHash('sha256').update(canonical({...state,status:'running',version:0})).digest('hex')){this.clearCandidate(turnId);return null;}
    const value=JSON.parse(row.plan_json);return value?.__keeperCandidate===1?value.plan:value;
  }
  candidateContext(turnId:string):Record<string,unknown> {
    if(!this.candidatePlan(turnId))return {};
    const row=this.db.query<{plan_json:string},[string]>('SELECT plan_json FROM keeper_candidates WHERE turn_id=?').get(turnId);const value=row?JSON.parse(row.plan_json):null;return value?.__keeperCandidate===1?value.context??{}:{};
  }
  saveCandidate(turn:KeeperTurn,plan:unknown,context:Record<string,unknown>={}):void {
    this.candidatePlan(turn.id);const state=this.state(turn.sessionId);
    if(!state||state.status!=='running'||state.version!==turn.baseVersion)throw new Error('世界状态已改变，未保留待审候选');
    const hash=createHash('sha256').update(canonical({...state,status:'running',version:0})).digest('hex');
    this.db.run('INSERT INTO keeper_candidates VALUES (?,?,?) ON CONFLICT(turn_id) DO UPDATE SET state_hash=excluded.state_hash,plan_json=excluded.plan_json',[turn.id,hash,JSON.stringify({__keeperCandidate:1,plan,context})]);
  }
  worldEvents(sessionId:string,ids:string[]):WorldEvent[] {
    if(ids.length>64)throw Error('世界事件读取预算超限');
    return ids.map(id=>{const row=this.db.query<{event_json:string},[string,string]>('SELECT event_json FROM keeper_world_events WHERE session_id=? AND event_id=?').get(sessionId,id);if(!row)throw Error(`本团世界事件不存在：${id}`);return JSON.parse(row.event_json);});
  }
  worldHistory(sessionId:string,entityId:string,offset=0):{total:number;events:WorldEvent[]} {
    if(!Number.isSafeInteger(offset)||offset<0||offset>100000||entityId.length>120)throw Error('世界历史查询无效');
    const where='session_id=? AND EXISTS (SELECT 1 FROM json_each(json_extract(event_json,\'$.entityIds\')) WHERE value=?)';
    const total=this.db.query<{total:number},[string,string]>(`SELECT count(*) AS total FROM keeper_world_events WHERE ${where}`).get(sessionId,entityId)!.total;
    const events=this.db.query<{event_json:string},[string,string,number]>(`SELECT event_json FROM keeper_world_events WHERE ${where} ORDER BY revision DESC LIMIT 8 OFFSET ?`).all(sessionId,entityId,offset).reverse().map(r=>JSON.parse(r.event_json));return {total,events};
  }
  clearCandidate(turnId:string):void {
    this.db.run('CREATE TABLE IF NOT EXISTS keeper_candidates (turn_id TEXT PRIMARY KEY, state_hash TEXT NOT NULL, plan_json TEXT NOT NULL)');this.db.run('DELETE FROM keeper_candidates WHERE turn_id=?',[turnId]);
  }
  turnRandom(turnId:string):((min:number,max:number)=>number)&{position:()=>number;seek:(position:number)=>void} {
    // Seed is created after plan approval, outside receipt generation transactions.
    // Even a crash/exception after a draw cannot cause a reroll on restart.
    this.db.run('CREATE TABLE IF NOT EXISTS keeper_random_seeds (turn_id TEXT PRIMARY KEY, seed TEXT NOT NULL)');
    this.db.run('CREATE TABLE IF NOT EXISTS keeper_random_draws (turn_id TEXT NOT NULL, draw_index INTEGER NOT NULL, min INTEGER NOT NULL, max INTEGER NOT NULL, value INTEGER NOT NULL, counter_end INTEGER NOT NULL, PRIMARY KEY(turn_id,draw_index))');
    this.db.run('INSERT OR IGNORE INTO keeper_random_seeds VALUES (?,?)',[turnId,randomBytes(32).toString('hex')]);
    const seed=this.db.query<{seed:string},[string]>('SELECT seed FROM keeper_random_seeds WHERE turn_id=?').get(turnId)!.seed;
    let index=0,drawIndex=0;
    const random=(min:number,max:number)=>{
      if(!Number.isSafeInteger(min)||!Number.isSafeInteger(max)||max<min||max-min>=0x100000000)throw new Error('骰子范围无效');
      if(drawIndex>=2048)throw new Error('本轮骰子预算耗尽');
      const position=drawIndex++;
      const old=this.db.query<{min:number;max:number;value:number;counter_end:number},[string,number]>('SELECT min,max,value,counter_end FROM keeper_random_draws WHERE turn_id=? AND draw_index=?').get(turnId,position);
      if(old){if(old.min!==min||old.max!==max)throw new Error('已有骰子的范围已改变，拒绝改骰');index=old.counter_end;return old.value;}
      const size=max-min+1,limit=Math.floor(0x100000000/size)*size;
      while(true){const value=createHmac('sha256',Buffer.from(seed,'hex')).update(String(index++)).digest().readUInt32BE(0);if(value<limit){const roll=min+value%size;this.db.run('INSERT INTO keeper_random_draws VALUES (?,?,?,?,?,?)',[turnId,position,min,max,roll,index]);return roll;}}
    };
    return Object.assign(random,{position:()=>drawIndex,seek:(position:number)=>{
      if(!Number.isSafeInteger(position)||position<drawIndex||position>2048)throw new Error('骰子游标无效');
      if(position===drawIndex)return;
      const row=this.db.query<{counter_end:number},[string,number]>('SELECT counter_end FROM keeper_random_draws WHERE turn_id=? AND draw_index=?').get(turnId,position-1);if(!row)throw new Error('骰子回执的游标没有原始记录');index=row.counter_end;drawIndex=position;
    }});
  }
  approvePlan(turn:KeeperTurn,plan:unknown,audit:unknown):void {
    // No await inside this synchronous transaction. Approval precedes every random draw.
    this.approvedPlan(turn.id);
    this.db.transaction(()=>{
      const current=this.state(turn.sessionId);
      if(!current||current.status!=='running'||current.version!==turn.baseVersion)throw new Error('审查期间世界状态已改变，未锁定计划或掷骰');
      if(this.receipts(turn.id).length)throw new Error('已有规则回执，不能另批计划');
      this.db.run('INSERT INTO keeper_plans VALUES (?,?,?,?)',[turn.id,turn.baseVersion,JSON.stringify(plan),JSON.stringify(audit)]);
      this.clearCandidate(turn.id);
    })();
  }
  receipt(turnId: string, key: string, tool: string, args: Record<string,unknown>, generate:()=>ToolReceipt, replayOnly=false): ToolReceipt {
    const hash=createHash('sha256').update(canonical({tool,args})).digest('hex');
    const existing=this.db.query<{args_hash:string;receipt_json:string},[string,string]>('SELECT * FROM keeper_receipts WHERE turn_id=? AND key=?').get(turnId,key);
    if(existing){if(existing.args_hash!==hash)throw new Error('检定回执参数冲突，不能重掷或改难度');return JSON.parse(existing.receipt_json);}
    if(replayOnly)throw new Error('重试不得新增骰子，必须使用已有检定回执');
    // Generation is synchronous, with no await/interleaving. Draws intentionally
    // persist outside the receipt insertion transaction, even if rules throw.
    const receipt=generate();
    return this.db.transaction(()=>{
      const old=this.db.query<{args_hash:string;receipt_json:string},[string,string]>('SELECT * FROM keeper_receipts WHERE turn_id=? AND key=?').get(turnId,key);
      if(old) {
        if(old.args_hash!==hash)throw new Error('检定回执参数冲突，不能重掷或改难度');
        return JSON.parse(old.receipt_json) as ToolReceipt;
      }
      if(replayOnly)throw new Error('重试不得新增骰子，必须使用已有检定回执');
      this.db.run('INSERT INTO keeper_receipts VALUES (?,?,?,?)',[turnId,key,hash,JSON.stringify(receipt)]);
      return receipt;
    })();
  }
  trace(turnId: string, entry: unknown): void {
    const row=this.db.query<{trace_json:string},[string]>('SELECT trace_json FROM keeper_turns WHERE id=?').get(turnId);
    if(!row)return;
    const trace=JSON.parse(row.trace_json) as unknown[]; trace.push(entry);
    this.db.run('UPDATE keeper_turns SET trace_json=? WHERE id=?',[JSON.stringify(trace.slice(-40)),turnId]);
  }
  fail(turnId: string, error: string): void {
    this.db.run("UPDATE keeper_turns SET status='failed',error=?,updated_at=? WHERE id=? AND status!='committed'",[error.slice(0,1200),new Date().toISOString(),turnId]);
  }
  rejectChoice(turnId:string,error:string):void {
    if(this.receipts(turnId).length)throw new Error('有规则回执的回合不能作为无效输入丢弃');
    this.db.run("UPDATE keeper_turns SET status='rejected',error=? WHERE id=? AND status!='committed'",[error,turnId]);
  }
  commit(turn: KeeperTurn, next: KeeperState, draft: KeeperDraft, audit: unknown): void {
    this.db.transaction(()=>{
      const current=this.state(turn.sessionId);
      if(!current || current.version!==turn.baseVersion || current.status!=='running')throw new Error('团已暂停/结束或版本改变，未提交本轮');
      if(this.turn(turn.id)?.status==='committed')throw new Error('回合已提交');
      next.version=current.version+1;
      for(const event of next.world?.pendingEvents??[])this.db.run('INSERT INTO keeper_world_events(session_id,event_id,revision,at_second,event_json,turn_id) VALUES (?,?,?,?,?,?)',[next.id,event.id,event.revision,event.atSecond,JSON.stringify(event),turn.id]);
      this.writeState(next,current.version);
      const now=new Date().toISOString();
      this.db.run("UPDATE keeper_turns SET status='committed',error=NULL,output_json=?,updated_at=? WHERE id=?",[JSON.stringify(draft),now,turn.id]);
      this.db.run("INSERT INTO keeper_events(session_id,version,turn_id,type,payload_json,created_at) VALUES (?,?,?,'turn',?,?)",[next.id,next.version,turn.id,JSON.stringify({state:next,audit}),now]);
      // Old player APIs only read public projections. Never insert private text or keeper planning here.
      const publicMessage=(id:string,role:string,content:string,userId:number|null,name:string)=>{
        if(!content)return;
        this.db.run('INSERT INTO kp_messages(id,session_id,role,user_id,display_name,content,timestamp,is_summarized) VALUES (?,?,?,?,?,?,?,0)',[id,next.id,role,userId,name,content,now]);
        this.db.run("INSERT INTO kp_events(id,session_id,type,channel_id,actor_id,visibility,payload_json,created_at) VALUES (?,?,'message','main',?,'public',?,?)",[`${id}:event`,next.id,userId,JSON.stringify({id,role,userId,displayName:name,content,timestamp:now,isSummarized:false}),now]);
      };
      if(turn.input.kind==='action')publicMessage(`${turn.id}:input`,'player',turn.input.text,turn.input.actorId,next.players.find(p=>p.userId===turn.input.actorId)?.name??String(turn.input.actorId));
      publicMessage(`${turn.id}:public`,'kp',draft.publicText,null,'Keeper');
      const pack=this.pack(next.scenarioId);
      const locations=[...new Set(next.players.map(p=>p.sceneId))];
      const sceneName=locations.length===1?scenesFor(next,pack).find(s=>s.id===locations[0])!.name:'分线中';
      this.db.run("INSERT INTO kp_scenes(session_id,name,description,active_npcs_json,updated_at) VALUES (?,?,'','[]',?) ON CONFLICT(session_id) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at",[next.id,sceneName,now]);
      // Same commit as injury/outbox: a crash cannot lose the next NPC turn.
      if(needsWorldTurn(next)&&!this.queued(next.id).some(t=>t.input.kind==='world'))this.newTurn(next,worldInput(next),true);
    })();
  }
  history(sessionId: string, userId?: number, limit=16, keeper=false): Array<{role:string;content:string}> {
    const turns=this.db.query<Row,[string,number]>("SELECT * FROM keeper_turns WHERE session_id=? AND status='committed' ORDER BY rowid DESC LIMIT ?").all(sessionId,limit).map(turnFrom).reverse();
    return turns.flatMap(t=>[
      ...(t.input.kind==='world'&&!keeper?[]:[{role:'user',content:JSON.stringify({actorId:t.input.actorId,kind:t.input.kind,text:t.input.text,...(t.input.origin?{origin:t.input.origin}:{})})}]),
      {role:'assistant',content:JSON.stringify({publicText:t.output?.publicText,privateTexts:keeper?t.output?.privateTexts:t.output?.privateTexts.filter(p=>p.userId===userId)})},
    ]);
  }
}
