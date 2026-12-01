import {randomUUID} from 'crypto';
import type {Database} from 'bun:sqlite';
import type {KeeperStore} from './store';
import type {KeeperTurn} from './types';

export type WaitingAudience='all'|number;
export type WaitingStatus='generating'|'held'|'rejected'|'ready'|'sending'|'sent'|'uncertain'|'cancelled'|'retracted'|'retraction-failed';
export interface WaitingNotice {
  id:string;sessionId:string;turnId:string;baseVersion:number;groupId:number;audience:WaitingAudience;
  text:string;status:WaitingStatus;messageId:string|null;audit:unknown;
}
type Row={id:string;session_id:string;turn_id:string;base_version:number;group_id:number;audience_json:string;text:string;status:WaitingStatus;message_id:string|null;audit_json:string};
const from=(r:Row):WaitingNotice=>({id:r.id,sessionId:r.session_id,turnId:r.turn_id,baseVersion:r.base_version,groupId:r.group_id,audience:JSON.parse(r.audience_json),text:r.text,status:r.status,messageId:r.message_id,audit:JSON.parse(r.audit_json)});

export function migrateWaitingSchema(db:Database):void {
  db.exec(`CREATE TABLE IF NOT EXISTS keeper_wait_notices (
    id TEXT PRIMARY KEY,session_id TEXT NOT NULL,turn_id TEXT NOT NULL,base_version INTEGER NOT NULL,
    group_id INTEGER NOT NULL,audience_json TEXT NOT NULL,text TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,
    message_id TEXT,audit_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL
  );CREATE INDEX IF NOT EXISTS idx_keeper_wait_session ON keeper_wait_notices(session_id,turn_id);`);
}

/** Presentation outbox: never modifies session versions, game history, events, rules or entropy. */
export class WaitingStore {
  constructor(private keeper:KeeperStore){migrateWaitingSchema(keeper.db);}
  current(turn:Pick<KeeperTurn,'id'|'sessionId'|'baseVersion'>):boolean {
    const s=this.keeper.state(turn.sessionId),t=this.keeper.turn(turn.id);
    return !!s&&s.status==='running'&&s.version===turn.baseVersion&&t?.status==='pending'&&t.baseVersion===turn.baseVersion&&t.sessionId===s.id;
  }
  begin(turn:KeeperTurn,groupId:number,audience:WaitingAudience,audit:unknown):WaitingNotice|null {
    if(!this.current(turn))return null;
    const id=`keeper-wait-${randomUUID()}`,now=new Date().toISOString();
    this.keeper.db.run("INSERT INTO keeper_wait_notices VALUES (?,?,?,?,?,?,'','generating',NULL,?,?,?)",[id,turn.sessionId,turn.id,turn.baseVersion,groupId,JSON.stringify(audience),JSON.stringify(audit),now,now]);
    return this.get(id)!;
  }
  get(id:string):WaitingNotice|null {const r=this.keeper.db.query<Row,[string]>('SELECT * FROM keeper_wait_notices WHERE id=?').get(id);return r?from(r):null;}
  update(id:string,status:WaitingStatus,options:{text?:string;audit?:unknown;messageId?:string}={}):void {
    const old=this.get(id);if(!old)return;
    this.keeper.db.run('UPDATE keeper_wait_notices SET status=?,text=?,audit_json=?,message_id=?,updated_at=? WHERE id=?',[status,options.text??old.text,JSON.stringify(options.audit??old.audit),options.messageId??old.messageId,new Date().toISOString(),id]);
  }
  claim(id:string,turn:KeeperTurn):boolean {
    return this.keeper.db.transaction(()=>{
      if(!this.current(turn))return false;
      return this.keeper.db.run("UPDATE keeper_wait_notices SET status='sending',updated_at=? WHERE id=? AND turn_id=? AND status='ready'",[new Date().toISOString(),id,turn.id]).changes===1;
    })();
  }
  previous(turnId:string):string[]{return this.keeper.db.query<{text:string},[string]>("SELECT text FROM keeper_wait_notices WHERE turn_id=? AND message_id IS NOT NULL ORDER BY rowid DESC LIMIT 4").all(turnId).reverse().map(r=>r.text);}
  unfinished():WaitingNotice[]{return this.keeper.db.query<Row,[]>("SELECT * FROM keeper_wait_notices WHERE status IN ('generating','ready','sending','sent') ORDER BY rowid LIMIT 1000").all().map(from);}
}
