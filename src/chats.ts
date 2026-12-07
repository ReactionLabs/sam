import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join,resolve } from "node:path";
import { normalizeMessageSource, type StoredMessageSource } from "./message-provenance.js";
import { recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

export const teamEventKinds = ["message", "tool", "result", "assignment"] as const;
export type TeamEventKind = (typeof teamEventKinds)[number];
export interface TeamEvent { id:string; chat_id:string; agent:string; kind:TeamEventKind; content:string; created_at:string }
export interface ChatRecord { id:string; title:string; created_at:string; updated_at:string; parent_chat_id?:string|null; pinned?:number; agent_name?:string|null; visitor?:number; archived?:number }
export interface AgentProfile { id:string; name:string; instructions:string; created_at:string; model:string|null; connector_id:string|null; provider:string|null }
export interface ChatMessage { id:string; chat_id:string; role:"user"|"assistant"; content:string; created_at:string; reaction:string|null; partial:number; source:StoredMessageSource }
// A reaction is a single emoji or a short emoji sequence (flags, ZWJ
// families, keycaps, skin tones) - never text. This one validator
// fences the sam_react tool, the dashboard badges, and the CLI verb.
export function isReactionText(value:string):boolean{
  if(typeof value!=="string"||!value||value.length>24)return false;
  return /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3|[\uFE0F\u200D]|\p{Emoji_Modifier})+$/u.test(value);
}
export interface ChatCompaction { chat_id:string; covered:number; summary:string; updated_at:string }
// Turn a person's question into a safe FTS5 MATCH expression: plain
// terms only (letters, numbers, underscore), deduplicated, capped at
// 8, each a prefix term, joined with AND. Quotes, operators, and
// punctuation in the question can never throw an FTS syntax error or
// steer the query - they simply vanish. No terms means no search.
export function ftsChatMatch(query:string):string|null{
  const terms=query.toLowerCase().match(/[\p{L}\p{N}_]+/gu)??[];
  const unique=[...new Set(terms)].slice(0,8);
  if(!unique.length)return null;
  return unique.map(t=>t+"*").join(" AND ");
}
// Failure visibility (gap found 2026-11-15, hourly run
// 01:04 EST): chats.db is the store every conversation
// lives in - chats, messages, team events, agent profiles,
// and compactions, all behind this one class. The handle
// opens once in the constructor (which also runs the schema
// creation, the column migrations, and the FTS rebuild) and
// every method touched it raw: create / branch / add /
// savePartial ride every turn's persistence, messages / get
// / list / agents ride every turn's context assembly, and
// the dashboard, the doors, and the CLI ride the rest. A
// dead chats.db threw into whichever catch wrapped the call
// with the seam unnamed (the compaction family names its
// own slice of this store; the store itself was unnamed),
// and any reader folding a dead store as "no chats" would
// silently empty every conversation dressed as a fresh
// install. Now the store's touches own their failure (the
// minis / providers precedent, adapted to a class): a
// failed touch ledgers ONE chat-store-failed line (the
// constructor's open at phase write, because the open
// performs the schema writes; read methods at phase read;
// mutating methods at phase write; actor sam; the verbatim
// reason collapsed and capped; never any chat record -
// titles, message content, and profile instructions are
// the owner's words, not failure data), tags the error,
// and rethrows exactly, so every caller's handling is
// unchanged and reads still fail closed. A touch already
// ledgered by an inner door keeps its one line and gains
// no second. Validation and data errors (bad title /
// profile / message / reaction / compaction / event
// shapes, Chat not found, Parent chat not found, Agent
// limit reached) are not store failures and ledger
// nothing.
export type ChatStorePhase = "read" | "write";

export function chatStoreFailureSummary(phase: ChatStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Chat store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a chat-store-failed line carries (census sprint
 * 2026-11-17): recordChatStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function chatStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordChatStoreFailure(root: string, phase: ChatStorePhase, error: unknown): void {
  const reason = chatStoreFailureReason(error);
  recordActivity(root, "sam", "chat-store-failed", chatStoreFailureSummary(phase, reason));
}

function tagChatStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { chatStoreLedgered?: boolean }).chatStoreLedgered = true;
  }
}

export function isChatStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { chatStoreLedgered?: boolean }).chatStoreLedgered === true;
}

const CHAT_STORE_VALIDATION = [/^Chat title must be 1 to 120 characters$/, /^Invalid agent profile$/, /^Invalid branch title$/, /^Parent chat not found$/, /^Agent limit reached$/, /^Invalid pin state$/, /^Invalid archive state$/, /^Chat not found$/, /^Invalid chat message$/, /^Invalid reaction:/, /^Invalid compaction$/, /^Invalid team event/];

function isChatStoreValidation(error: unknown): boolean {
  return error instanceof Error && CHAT_STORE_VALIDATION.some(re => re.test(error.message));
}

function failChatStore(root: string, phase: ChatStorePhase, error: unknown): never {
  if (!isChatStoreLedgered(error) && !isChatStoreValidation(error)) recordChatStoreFailure(root, phase, error);
  if (!isChatStoreValidation(error)) tagChatStoreLedgered(error);
  throw error;
}

export class ChatStore {
  private db:Database.Database;
  private root:string;
  constructor(workspace:string){
    this.root=resolve(workspace);
    let db:Database.Database|undefined;
    try {
      const root=join(this.root,".sam");mkdirSync(root,{recursive:true});
      db=openDatabase(join(root,"chats.db"));
      db.exec(`CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY,title TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_messages (id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id),role TEXT NOT NULL CHECK(role IN ('user','assistant')),content TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_messages_by_chat ON chat_messages(chat_id,created_at);
      CREATE TABLE IF NOT EXISTS team_events (id TEXT PRIMARY KEY,chat_id TEXT NOT NULL REFERENCES chats(id),agent TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('message','tool','result','assignment')),content TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS team_events_by_chat ON team_events(chat_id,created_at);
      CREATE TABLE IF NOT EXISTS agent_profiles (id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,instructions TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS chat_compactions (chat_id TEXT PRIMARY KEY REFERENCES chats(id),covered INTEGER NOT NULL,summary TEXT NOT NULL,updated_at TEXT NOT NULL);`);
      const cols=db.pragma("table_info(chats)") as Array<{name:string}>;
      if(!cols.some(c=>c.name==="parent_chat_id"))db.exec("ALTER TABLE chats ADD COLUMN parent_chat_id TEXT REFERENCES chats(id)");
      if(!cols.some(c=>c.name==="pinned"))db.exec("ALTER TABLE chats ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1))");
      if(!cols.some(c=>c.name==="agent_name"))db.exec("ALTER TABLE chats ADD COLUMN agent_name TEXT");
      // Visitor chats (P12): the person talking is a customer, not the owner.
      // Their text never becomes preference, law, or confirmed fact.
      if(!cols.some(c=>c.name==="visitor"))db.exec("ALTER TABLE chats ADD COLUMN visitor INTEGER NOT NULL DEFAULT 0 CHECK(visitor IN (0,1))");
      if(!cols.some(c=>c.name==="archived"))db.exec("ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))");
      const acols=db.pragma("table_info(agent_profiles)") as Array<{name:string}>;
      if(!acols.some(c=>c.name==="model"))db.exec("ALTER TABLE agent_profiles ADD COLUMN model TEXT");
      if(!acols.some(c=>c.name==="connector_id"))db.exec("ALTER TABLE agent_profiles ADD COLUMN connector_id TEXT");
      if(!acols.some(c=>c.name==="provider"))db.exec("ALTER TABLE agent_profiles ADD COLUMN provider TEXT");
      const mcols=db.pragma("table_info(chat_messages)") as Array<{name:string}>;
      if(!mcols.some(c=>c.name==="reaction"))db.exec("ALTER TABLE chat_messages ADD COLUMN reaction TEXT");
      if(!mcols.some(c=>c.name==="partial"))db.exec("ALTER TABLE chat_messages ADD COLUMN partial INTEGER NOT NULL DEFAULT 0");
      // Message provenance. This constructor is the opener of chats.db
      // on this tip (src/sqlite.ts openDatabase lives on grok/fix-f1,
      // unmerged). The column is added here so every reader sees it.
      // Existing rows take the default: unknown.
      if(!mcols.some(c=>c.name==="source"))db.exec("ALTER TABLE chat_messages ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown'");
      // Full-text chat search (Plan Phase B item 4): an FTS5 external-content
      // index over chat_messages, the MemoryStore pattern - triggers keep it
      // in step with inserts, and a DB that predates the index gets one
      // rebuild so its existing conversations are searchable from the start.
      const hadFts=!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_messages_fts'").get();
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chat_messages_fts USING fts5(content, content='chat_messages', content_rowid='rowid');
      CREATE TRIGGER IF NOT EXISTS chat_messages_fts_insert AFTER INSERT ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(rowid,content) VALUES(new.rowid,new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS chat_messages_fts_delete AFTER DELETE ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(chat_messages_fts,rowid,content) VALUES('delete',old.rowid,old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS chat_messages_fts_update AFTER UPDATE ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(chat_messages_fts,rowid,content) VALUES('delete',old.rowid,old.content);
        INSERT INTO chat_messages_fts(rowid,content) VALUES(new.rowid,new.content);
      END;`);
      if(!hadFts)db.exec("INSERT INTO chat_messages_fts(chat_messages_fts) VALUES('rebuild')");
    } catch (error) { failChatStore(this.root,"write",error); }
    this.db=db as Database.Database;
  }
  // One store touch: run it, and on failure ledger exactly
  // one chat-store-failed line for this phase (unless an
  // inner door already ledgered it, or it is a validation /
  // data error), tag, and rethrow exactly.
  private touch<T>(phase:ChatStorePhase, fn:()=>T):T{
    try { return fn(); }
    catch (error) { failChatStore(this.root, phase, error); }
  }
  create(title:string,agentName?:string|null,opts?:{visitor?:boolean}):ChatRecord {
    return this.touch("write", () => {
      if(!title.trim()||title.length>120)throw new Error("Chat title must be 1 to 120 characters");
      if(agentName!==undefined&&agentName!==null&&!/^[a-z][a-z0-9._-]{0,63}$/.test(agentName))throw new Error("Invalid agent profile");
      const now=new Date().toISOString(),item={id:randomUUID(),title:title.trim(),created_at:now,updated_at:now,agent_name:agentName??null,visitor:opts?.visitor?1:0};
      this.db.prepare("INSERT INTO chats (id,title,created_at,updated_at,agent_name,visitor) VALUES (@id,@title,@created_at,@updated_at,@agent_name,@visitor)").run(item);return item;
    });
  }
  isVisitor(id:string):boolean{
    return this.touch("read", () => {
      const row=this.db.prepare("SELECT visitor FROM chats WHERE id=?").get(id) as {visitor:number}|undefined;
      return !!row&&row.visitor===1;
    });
  }
  branch(parentId:string,title:string):ChatRecord {
    return this.touch("write", () => {
      if(!title.trim()||title.length>120)throw new Error("Invalid branch title");
      const now=new Date().toISOString();
      const item={id:randomUUID(),title:title.trim(),created_at:now,updated_at:now,parent_chat_id:parentId,agent_name:null as string|null,visitor:0};
      this.db.transaction(()=>{
        const parent=this.db.prepare("SELECT agent_name,visitor FROM chats WHERE id=?").get(parentId) as {agent_name:string|null;visitor?:number}|undefined;
        if(!parent)throw new Error("Parent chat not found");
        item.agent_name=parent.agent_name;
        item.visitor=parent.visitor===1?1:0;
        this.db.prepare("INSERT INTO chats (id,title,created_at,updated_at,parent_chat_id,agent_name,visitor) VALUES (@id,@title,@created_at,@updated_at,@parent_chat_id,@agent_name,@visitor)").run(item);
        const history=this.messages(parentId);
        for(const m of history){this.db.prepare("INSERT INTO chat_messages (id,chat_id,role,content,created_at,partial,source) VALUES (?,?,?,?,?,?,?)").run(randomUUID(),item.id,m.role,m.content,m.created_at,m.partial?1:0,m.source);}
      })();
      return item;
    });
  }
  agents():AgentProfile[]{return this.touch("read", () => this.db.prepare("SELECT * FROM agent_profiles ORDER BY name LIMIT 100").all() as AgentProfile[]);}
  createAgent(name:string,instructions:string,opts?:{model?:string|null;connectorId?:string|null;provider?:string|null}):AgentProfile{
    return this.touch("write", () => {
      if(!/^[a-z][a-z0-9._-]{0,63}$/.test(name)||!instructions.trim()||instructions.length>4000)throw new Error("Invalid agent profile");
      const model=opts?.model??null,connectorId=opts?.connectorId??null,provider=opts?.provider??null;
      if(model!==null&&!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(model))throw new Error("Invalid agent profile");
      if(provider!==null&&!/^[a-z][a-z0-9._-]{0,31}$/.test(provider))throw new Error("Invalid agent profile");
      if(connectorId!==null&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(connectorId))throw new Error("Invalid agent profile");
      if(this.agents().length>=100)throw new Error("Agent limit reached");
      const agent={id:randomUUID(),name,instructions:instructions.trim(),created_at:new Date().toISOString(),model,connector_id:connectorId,provider};
      this.db.prepare("INSERT INTO agent_profiles (id,name,instructions,created_at,model,connector_id,provider) VALUES (@id,@name,@instructions,@created_at,@model,@connector_id,@provider)").run(agent);return agent;
    });
  }
  // Re-pinning (found live 2026-11-09): profiles were create-only, so moving
  // a profile to a new model meant a direct UPDATE on chats.db. These are
  // the store-level update the CLI `agents set-model` / `set-connector`
  // verbs ride on. Validation is exactly createAgent's: a bad value throws
  // "Invalid agent profile"; an unknown name returns null and changes
  // nothing. null clears the pin (back to the route tier / no connector).
  setAgentModel(name:string,model:string|null):AgentProfile|null{
    return this.touch("write", () => {
      if(model!==null&&!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(model))throw new Error("Invalid agent profile");
      if(this.db.prepare("UPDATE agent_profiles SET model=? WHERE name=?").run(model,name).changes!==1)return null;
      return this.agents().find(a=>a.name===name)??null;
    });
  }
  setAgentProvider(name:string,provider:string|null):AgentProfile|null{
    return this.touch("write", () => {
      if(provider!==null&&!/^[a-z][a-z0-9._-]{0,31}$/.test(provider))throw new Error("Invalid agent profile");
      if(this.db.prepare("UPDATE agent_profiles SET provider=? WHERE name=?").run(provider,name).changes!==1)return null;
      return this.agents().find(a=>a.name===name)??null;
    });
  }
  setAgentConnector(name:string,connectorId:string|null):AgentProfile|null{
    return this.touch("write", () => {
      if(connectorId!==null&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(connectorId))throw new Error("Invalid agent profile");
      if(this.db.prepare("UPDATE agent_profiles SET connector_id=? WHERE name=?").run(connectorId,name).changes!==1)return null;
      return this.agents().find(a=>a.name===name)??null;
    });
  }
  // Instructions rewrite (found live 2026-11-20): the pins above got
  // re-pin verbs in 2026-11-09, but a profile's instructions stayed
  // create-only, so when a profile's facts changed (the second-shift
  // profile still told every turn its connector "arrives separately"
  // a day after the connector was paired and approved) the only fix
  // was a direct UPDATE on chats.db. Validation is exactly
  // createAgent's: the text is trimmed, must be non-empty and at most
  // 4000 chars; a bad value throws "Invalid agent profile"; an
  // unknown name returns null and changes nothing. Instructions can
  // be rewritten but never cleared - a profile always has some.
  setAgentInstructions(name:string,instructions:string):AgentProfile|null{
    return this.touch("write", () => {
      if(!instructions.trim()||instructions.length>4000)throw new Error("Invalid agent profile");
      if(this.db.prepare("UPDATE agent_profiles SET instructions=? WHERE name=?").run(instructions.trim(),name).changes!==1)return null;
      return this.agents().find(a=>a.name===name)??null;
    });
  }
  rename(id:string,title:string):boolean{
    return this.touch("write", () => {
      if(!title.trim()||title.length>120)throw new Error("Chat title must be 1 to 120 characters");
      return this.db.prepare("UPDATE chats SET title=?,updated_at=? WHERE id=?").run(title.trim(),new Date().toISOString(),id).changes===1;
    });
  }
  setAgent(id:string,agentName:string|null):boolean{
    return this.touch("write", () => {
      if(agentName!==null&&!/^[a-z][a-z0-9._-]{0,63}$/.test(agentName))throw new Error("Invalid agent profile");
      return this.db.prepare("UPDATE chats SET agent_name=?,updated_at=? WHERE id=?").run(agentName,new Date().toISOString(),id).changes===1;
    });
  }
  pin(id:string,pinned:boolean):boolean{
    return this.touch("write", () => {
      if(typeof pinned!=="boolean")throw new Error("Invalid pin state");
      return this.db.prepare("UPDATE chats SET pinned=? WHERE id=?").run(pinned?1:0,id).changes===1;
    });
  }
  archive(id:string,archived:boolean):boolean{
    return this.touch("write", () => {
      if(typeof archived!=="boolean")throw new Error("Invalid archive state");
      return this.db.prepare("UPDATE chats SET archived=? WHERE id=?").run(archived?1:0,id).changes===1;
    });
  }
  get(id:string):ChatRecord|null{
    return this.touch("read", () => (this.db.prepare("SELECT * FROM chats WHERE id=?").get(id) as ChatRecord|undefined)??null);
  }
  list(opts?:{includeArchived?:boolean}):ChatRecord[]{return this.touch("read", () => this.db.prepare("SELECT * FROM chats"+(opts?.includeArchived?"":" WHERE archived=0")+" ORDER BY pinned DESC,updated_at DESC LIMIT 200").all() as ChatRecord[]);}
  lastActivity():Array<{chat_id:string;last_message_at:string;messages:number}>{
    return this.touch("read", () => this.db.prepare("SELECT chat_id, MAX(created_at) AS last_message_at, COUNT(*) AS messages FROM chat_messages GROUP BY chat_id").all() as Array<{chat_id:string;last_message_at:string;messages:number}>);
  }
  searchMessages(query:string,chatIds:string[],limit=20):Array<{chat_id:string;role:string;content:string;created_at:string}>{
    return this.touch("read", () => {
      if(!query.trim()||!chatIds.length)return [];
      const like="%"+query.replace(/[%_\\]/g,"\\$&")+"%";
      return this.db.prepare("SELECT chat_id,role,content,created_at FROM chat_messages WHERE chat_id IN ("+chatIds.map(()=>"?").join(",")+") AND content LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?").all(...chatIds,like,limit) as Array<{chat_id:string;role:string;content:string;created_at:string}>;
    });
  }
  // FTS search over the same store (Phase B item 4): multi-term,
  // prefix-aware, relevance-ranked by bm25, with the snippet cut by
  // FTS around the actual match. The chat-id list is the fence - the
  // caller (chat-manage) computes it from the acting profile, the
  // store never widens it.
  searchMessagesFts(query:string,chatIds:string[],limit=20):Array<{chat_id:string;message_id:string;role:string;content:string;created_at:string;snippet:string;rank:number}>{
    return this.touch("read", () => {
      const match=ftsChatMatch(query);
      if(!match||!chatIds.length)return [];
      const capped=Number.isInteger(limit)?Math.min(50,Math.max(1,limit)):20;
      return this.db.prepare("SELECT m.chat_id,m.id AS message_id,m.role,m.content,m.created_at,snippet(chat_messages_fts,0,'','',char(8230),24) AS snippet,bm25(chat_messages_fts) AS rank FROM chat_messages_fts JOIN chat_messages m ON m.rowid=chat_messages_fts.rowid WHERE chat_messages_fts MATCH ? AND m.chat_id IN ("+chatIds.map(()=>"?").join(",")+") ORDER BY rank,m.created_at DESC LIMIT ?").all(match,...chatIds,capped) as Array<{chat_id:string;message_id:string;role:string;content:string;created_at:string;snippet:string;rank:number}>;
    });
  }
  messages(id:string):ChatMessage[]{
    return this.touch("read", () => {
      if(!this.db.prepare("SELECT 1 FROM chats WHERE id=?").get(id))throw new Error("Chat not found");
      const rows=this.db.prepare("SELECT * FROM chat_messages WHERE chat_id=? ORDER BY rowid LIMIT 500").all(id) as ChatMessage[];
      // A tampered or pre-migration value never reaches the prompt as
      // free text. Only the five clients, or unknown, come back out.
      return rows.map(m=>({...m,source:normalizeMessageSource(m.source)}));
    });
  }
  add(id:string,role:"user"|"assistant",content:string,source?:unknown):ChatMessage {
    return this.touch("write", () => {
      if(!["user","assistant"].includes(role)||!content.trim()||content.length>20000)throw new Error("Invalid chat message");
      const stamped=normalizeMessageSource(source);
      const now=new Date().toISOString(),item:ChatMessage={id:randomUUID(),chat_id:id,role,content,created_at:now,reaction:null,partial:0,source:stamped};
      this.db.transaction(()=>{
        if(!this.db.prepare("SELECT 1 FROM chats WHERE id=?").get(id))throw new Error("Chat not found");
        this.db.prepare("INSERT INTO chat_messages (id,chat_id,role,content,created_at,source) VALUES (@id,@chat_id,@role,@content,@created_at,@source)").run(item);
        this.db.prepare("UPDATE chats SET updated_at=? WHERE id=?").run(now,id);
      })();
      return item;
    });
  }
  // A partial assistant row is an interrupted reply. partial=1 until
  // the turn finishes; readers must not treat it as a complete answer.
  openPartial(chatId:string):ChatMessage|null{
    return this.touch("read", () => {
      const rows=this.messages(chatId);
      const last=rows[rows.length-1];
      return last&&last.role==="assistant"&&last.partial===1?last:null;
    });
  }
  savePartial(chatId:string,messageId:string|null,content:string):string{
    return this.touch("write", () => {
      const text=content.slice(0,20000);
      if(!text.trim())throw new Error("Invalid chat message");
      if(messageId){
        const changed=this.db.prepare("UPDATE chat_messages SET content=?,partial=1 WHERE id=? AND chat_id=? AND role='assistant'").run(text,messageId,chatId).changes;
        if(changed===1)return messageId;
      }
      const now=new Date().toISOString();
      const item={id:randomUUID(),chat_id:chatId,role:"assistant" as const,content:text,created_at:now,reaction:null as string|null,partial:1};
      this.db.transaction(()=>{
        if(!this.db.prepare("SELECT 1 FROM chats WHERE id=?").get(chatId))throw new Error("Chat not found");
        this.db.prepare("INSERT INTO chat_messages (id,chat_id,role,content,created_at,partial) VALUES (@id,@chat_id,@role,@content,@created_at,@partial)").run(item);
        this.db.prepare("UPDATE chats SET updated_at=? WHERE id=?").run(now,chatId);
      })();
      return item.id;
    });
  }
  finishPartial(chatId:string,messageId:string,content:string):boolean{
    return this.touch("write", () => {
      const text=content.slice(0,20000);
      if(!text.trim())return false;
      return this.db.prepare("UPDATE chat_messages SET content=?,partial=0 WHERE id=? AND chat_id=? AND role='assistant'").run(text,messageId,chatId).changes===1;
    });
  }
  // Reactions (Dip, 2026-11-10): an emoji stamped on one message -
  // SAM's automatic seen/acknowledged marks and its deliberate
  // sam_react both land here. Null clears. The message must belong
  // to the named chat; a foreign id changes nothing and says so.
  setReaction(chatId:string,messageId:string,reaction:string|null):boolean{
    return this.touch("write", () => {
      if(reaction!==null&&!isReactionText(reaction))throw new Error("Invalid reaction: a single emoji or short emoji sequence, no text");
      const res=this.db.prepare("UPDATE chat_messages SET reaction=? WHERE id=? AND chat_id=?").run(reaction,messageId,chatId);
      return res.changes>0;
    });
  }
  // Context compaction (Plan Phase A item 2): one record per chat - how
  // many leading messages the stored summary covers, and the summary
  // itself. The raw messages are never deleted; the summary only
  // replaces them in the prompt. Lives in chats.db, so the nightly
  // backup carries it with the chat it belongs to.
  getCompaction(id:string):ChatCompaction|null{
    return this.touch("read", () => (this.db.prepare("SELECT * FROM chat_compactions WHERE chat_id=?").get(id) as ChatCompaction|undefined)??null);
  }
  setCompaction(id:string,covered:number,summary:string):ChatCompaction{
    return this.touch("write", () => {
      if(!Number.isInteger(covered)||covered<0||!summary.trim()||summary.length>20000)throw new Error("Invalid compaction");
      const item:ChatCompaction={chat_id:id,covered,summary,updated_at:new Date().toISOString()};
      this.db.transaction(()=>{
        if(!this.db.prepare("SELECT 1 FROM chats WHERE id=?").get(id))throw new Error("Chat not found");
        this.db.prepare("INSERT INTO chat_compactions (chat_id,covered,summary,updated_at) VALUES (@chat_id,@covered,@summary,@updated_at) ON CONFLICT(chat_id) DO UPDATE SET covered=@covered,summary=@summary,updated_at=@updated_at").run(item);
      })();
      return item;
    });
  }
  listCompactions():ChatCompaction[]{
    return this.touch("read", () => this.db.prepare("SELECT * FROM chat_compactions ORDER BY updated_at DESC LIMIT 200").all() as ChatCompaction[]);
  }
  events(id:string):TeamEvent[]{
    return this.touch("read", () => {
      if(!this.db.prepare("SELECT 1 FROM chats WHERE id=?").get(id))throw new Error("Chat not found");
      return this.db.prepare("SELECT * FROM team_events WHERE chat_id=? ORDER BY rowid LIMIT 500").all(id) as TeamEvent[];
    });
  }
  addEvent(id:string,agent:string,kind:TeamEvent["kind"],content:string):TeamEvent{
    return this.touch("write", () => {
      const kindBlocker = teamEventKindBlocker(kind);
      if (kindBlocker) throw new Error(kindBlocker);
      if(!/^[a-z][a-z0-9._-]{0,63}$/.test(agent)||!content.trim()||content.length>12000)throw new Error("Invalid team event");
      const item:TeamEvent={id:randomUUID(),chat_id:id,agent,kind,content,created_at:new Date().toISOString()};
      this.db.transaction(()=>{
        if(!this.db.prepare("SELECT 1 FROM chats WHERE id=?").get(id))throw new Error("Chat not found");
        this.db.prepare("INSERT INTO team_events VALUES (@id,@chat_id,@agent,@kind,@content,@created_at)").run(item);
        this.db.prepare("UPDATE chats SET updated_at=? WHERE id=?").run(item.created_at,id);
      })();return item;
    });
  }
  close(){this.db.close();}
}
function normalizeChatProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
/** The ONE source for why a chat cannot be created for this
 *  profile: the name is not in the profile registry ("sam",
 *  the implicit core profile, plus every registered agent),
 *  so a chat bound to it would resolve no registered profile
 *  and every turn in it would run unscoped - no instructions,
 *  no connector pin, no law of the person it was meant to be
 *  with. The dashboard door already refuses an unknown agent
 *  inline; the terminal creation doors (CLI `chats new
 *  --profile`, `sam tui --profile`) ride this source and
 *  refuse before creating anything. When exactly one valid
 *  profile matches the bad name folded for case and
 *  separators, the refusal names it ("Second Shift" ->
 *  "second-shift"). Null means the profile can be named.
 *  The store itself stays permissive by design: a profile
 *  removed after a chat names it leaves the chat with its
 *  stored binding, so ChatStore.create is NOT gated here. */
export function chatProfileBlocker(root: string, profile: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(profile)) return null;
  const target = normalizeChatProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeChatProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in chat detail. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

function foldTeamEventKindName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
/** The ONE source for why a team event cannot be recorded
 *  under this kind: the name is not one of the four kinds in
 *  the teamEventKinds registry, so the event would sit in a
 *  chat's thread under a kind no reader renders or counts
 *  as itself. ChatStore.addEvent is the ONE seam every kind
 *  rides (the CLI `chats event --kind` door casts the
 *  person's raw kind straight into it; the team runtime and
 *  orchestration writers name theirs there too, by
 *  construction exact), and it refused an unknown kind with
 *  the bare "Invalid team event" - the same text that also
 *  covers a bad agent shape and bad content, so the bad
 *  value was never echoed, none of the kinds named, and no
 *  fold correction offered. addEvent now throws this source
 *  before the remaining validation (which keeps the bare
 *  text), and the CLI door throws it before opening the
 *  store. The "Invalid team event" prefix is kept: the chat
 *  store's validation classification matches it, so a bad
 *  kind stays a validation error and never ledgers as a
 *  store failure. When exactly one kind matches the bad
 *  name folded for case and separators, the refusal names
 *  it ("Assign-ment" -> "assignment"). Null means the kind
 *  can be named. Stored event kinds stay permissive by
 *  design: read back as stored, the events reader never
 *  re-validates them. */
export function teamEventKindBlocker(value: unknown): string | null {
  if (typeof value === "string" && (teamEventKinds as readonly string[]).includes(value)) return null;
  const target = typeof value === "string" ? foldTeamEventKindName(value) : "";
  const matches = target ? teamEventKinds.filter(k => foldTeamEventKindName(k) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Invalid team event kind \"" + String(value) + "\". Kinds: " + teamEventKinds.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

/** The ONE source for why a chat event cannot be recorded
 *  under this agent name: the name is not in the profile
 *  registry ("sam", the implicit core profile, plus every
 *  registered agent), so an event stamped with it would
 *  sit in a real chat's thread (the dashboard renders team
 *  events as bubbles) attributed to an agent that does not
 *  exist - a phantom speaking in the record. The CLI
 *  `chats event --agent` door's own description already
 *  promised a registered agent identifier, but it passed
 *  the raw name into ChatStore.addEvent, which checks
 *  only the name's shape. That door now throws this
 *  source's text before recording anything. When exactly
 *  one valid profile matches the bad name folded for case
 *  and separators, the refusal names it ("Second Shift"
 *  -> "second-shift"). Null means the agent can be named.
 *  The store itself stays permissive by design: a profile
 *  removed after an event names it leaves the event with
 *  its stored attribution, and the internal writers name
 *  their agent by construction (the team runtime's "sam"
 *  and its standing members, which are registered agents
 *  by the time they speak, and the orchestration lane's
 *  "sam"), so ChatStore.addEvent is NOT gated here. */
function normalizeChatId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function describeChat(c: ChatRecord): string {
  return c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")";
}
/** The chat gate for the chats show door (refusal-class
 *  sweep, 2026-11-29): CLI `chats show <id>` rode
 *  ChatStore.messages directly with a raw id, so an unknown
 *  id - or a real chat id typed folded (upper-case, or
 *  without its hyphens) - died on the bare "Chat not found",
 *  echoing not even the value, naming no registry and
 *  offering no fold correction, at the door the owner uses
 *  to read back one conversation's messages. chatShowBlocker
 *  is the ONE source over the chat registry for this door:
 *  an exact id in ANY state reads no blocker (show is a pure
 *  read, and an archived chat stays inspectable, so the
 *  registry is list({includeArchived:true})); anything else
 *  refuses with the value echoed and the chats named as the
 *  registry, each described ONLY by id, profile, and state
 *  via describeChat - a chat's title and message content are
 *  the owner's words and never enter a refusal - plus a fold
 *  correction when exactly one chat id matches folded for
 *  case and separators via normalizeChatId. findChatForShow
 *  resolves an exact id or throws the blocker, and the CLI
 *  door rides the resolved canonical id into
 *  ChatStore.messages. messages keeps its bare "Chat not
 *  found" contract for internal callers (every turn's
 *  context assembly rides it) and get keeps its null
 *  contract - the seam stays as it is by design. */
function chatRegistryBlocker(root: string, value: unknown): string | null {
  const db = new ChatStore(root);
  let items: ChatRecord[];
  try { items = db.list({ includeArchived: true }); } finally { db.close(); }
  if (typeof value === "string" && items.some(c => c.id === value)) return null;
  const registry = items.length ? items.map(describeChat).join(", ") : "none";
  const target = typeof value === "string" ? normalizeChatId(value) : "";
  const matches = target ? items.filter(c => normalizeChatId(c.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown chat \"" + String(value) + "\". Chats: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
function findChatInRegistry(root: string, id: string, blocker: (root: string, value: unknown) => string | null): ChatRecord {
  const db = new ChatStore(root);
  try {
    const found = db.get(id);
    if (found) return found;
  } finally { db.close(); }
  throw new Error(blocker(root, id) ?? "Unknown chat \"" + id + "\"");
}
export function chatShowBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForShow(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatShowBlocker);
}
/** The chat gate for the chats read door (refusal-class
 *  sweep, 2026-11-29): CLI `chats read <id>` rode chatView
 *  in cli-views.ts, which passed the raw id straight into
 *  ChatStore.messages, so an unknown or folded id died on
 *  the same bare "Chat not found" as show did before its
 *  gate, at the door the owner uses to read back one
 *  conversation WITH its action cards. chatReadBlocker is
 *  the ONE source over the chat registry for this door; it
 *  shares the show door's registry logic through
 *  chatRegistryBlocker so the two pure-read doors can never
 *  drift: an exact id in ANY state reads no blocker (an
 *  archived chat stays inspectable); anything else refuses
 *  with the value echoed and the chats named as the
 *  registry, described ONLY by id, profile, and state via
 *  describeChat, plus the fold correction. findChatForRead
 *  resolves an exact id or throws the blocker, and chatView
 *  rides the resolved canonical id into both
 *  ChatStore.messages and its actions filter.
 *  ChatStore.messages and get keep their contracts for
 *  internal callers, exactly as under the show gate. */
export function chatReadBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForRead(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatReadBlocker);
}

/** The chat gate for the chats resume door (refusal-class
 *  sweep, 2026-11-29): CLI `chats resume <id>` rode
 *  ChatStore.openPartial with a raw id, and openPartial
 *  reads through ChatStore.messages, so an unknown id -
 *  or a real chat id typed folded (upper-case, or without
 *  its hyphens) - died on the bare "Chat not found",
 *  echoing not even the value, naming no registry and
 *  offering no fold correction, at the door the owner
 *  uses to continue a killed turn from its saved partial
 *  reply. Worse, the miss was indistinguishable in shape
 *  from the door's own state answers: a registered chat
 *  with no partial reads "No partial reply to resume",
 *  so the owner could not tell a wrong id from a chat
 *  that simply has nothing to resume. chatResumeBlocker
 *  is this door's name over the chat registry's ONE
 *  source: it shares the show/read doors' registry logic
 *  through chatRegistryBlocker so the chats doors can
 *  never drift - an exact id in ANY state reads no
 *  blocker (resolution only: whether a resolved chat has
 *  a partial to resume stays openPartial's own answer,
 *  and an archived chat's partial stays resumable
 *  through the door exactly as the seam reaches it);
 *  anything else refuses before anything is read or any
 *  turn runs, with the value echoed and the chats named
 *  as the registry, each described ONLY by id, profile,
 *  and state via describeChat - a chat's title and
 *  message content never enter a refusal - plus a fold
 *  correction when exactly one chat id matches folded
 *  for case and separators via normalizeChatId.
 *  findChatForResume resolves an exact id or throws the
 *  blocker, and the CLI door rides the resolved canonical
 *  id into openPartial, the message read-back, and the
 *  continuation turn. openPartial and messages keep
 *  their contracts for internal callers (agent-turn rides
 *  openPartial with constructed ids) - the seam stays as
 *  it is by design. */
export function chatResumeBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForResume(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatResumeBlocker);
}

/** The chat gate for the chats send door (refusal-class
 *  sweep, 2026-11-29): CLI `chats send <id> <message>`
 *  rode runChatTurn directly with a raw id, and
 *  runChatTurn resolves the chat deep in its seam (the
 *  history read, after route resolution), so an unknown
 *  id - or a real chat id typed folded (upper-case, or
 *  without its hyphens) - died on the bare "Chat not
 *  found", echoing not even the value, naming no
 *  registry and offering no fold correction, at the
 *  door the owner uses to run a turn from the terminal.
 *  Send is the chats family's first WRITE door in the
 *  census: a miss is not a failed read, it is a turn
 *  that starts against nothing - and because a thrown
 *  turn ledgers a turn-failed line (the 2026-11-29
 *  18:04 seam), a typo at this door also polluted the
 *  failure count the owner reads. chatSendBlocker is
 *  this door's name over the chat registry's ONE
 *  source: it shares the show/read/resume doors'
 *  registry logic through chatRegistryBlocker so the
 *  chats doors can never drift - an exact id in ANY
 *  state reads no blocker (resolution only: what a
 *  turn does with a resolved chat stays runChatTurn's
 *  own behavior, unchanged); anything else refuses
 *  BEFORE any turn runs, any model call is spent, any
 *  message is stored, or any turn-failed line is
 *  ledgered, with the value echoed and the chats named
 *  as the registry, each described ONLY by id, profile,
 *  and state via describeChat - a chat's title, its
 *  message content, and the message the owner tried to
 *  send never enter a refusal - plus a fold correction
 *  when exactly one chat id matches folded for case
 *  and separators via normalizeChatId.
 *  findChatForSend resolves an exact id or throws the
 *  blocker, and the CLI door rides the resolved
 *  canonical id into runChatTurn and turnActions.
 *  runChatTurn keeps its contract for internal callers
 *  (every surface constructs its chat ids) - the seam
 *  stays as it is by design. */
export function chatSendBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForSend(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatSendBlocker);
}

/** The chat gate for the relay door (refusal-class
 *  sweep, 2026-12-01): CLI `sam relay --chat <id>` never
 *  resolved the id through the chat registry at all -
 *  the action ran the FULL relay first (every route's
 *  model call spent, the relay ledger line written) and
 *  only then handed the raw id to ChatStore.add, which
 *  throws the bare "Chat not found", echoing not even
 *  the value, naming no registry and offering no fold
 *  correction - and because the throw precedes
 *  output(result), the answers the operator just paid
 *  for were never printed. A real chat id typed folded
 *  (upper-case, or without its hyphens) died the same
 *  way, after the same spend. chatRelayBlocker is this
 *  door's name over the chat registry's ONE source: it
 *  shares the show/read/send doors' registry logic
 *  through chatRegistryBlocker so the doors can never
 *  drift - an exact id in ANY state reads no blocker
 *  (resolution only: what ChatStore.add does with a
 *  resolved chat stays its own behavior, unchanged);
 *  anything else refuses BEFORE any route is resolved,
 *  any model call is spent, any relay line is
 *  ledgered, or any message is stored, with the value
 *  echoed and the chats named as the registry, each
 *  described ONLY by id, profile, and state via
 *  describeChat - a chat's title, its message content,
 *  and the relay prompt never enter a refusal - plus
 *  a fold correction when exactly one chat id matches
 *  folded for case and separators via normalizeChatId.
 *  findChatForRelay resolves an exact id or throws the
 *  blocker, and the CLI door rides the resolved
 *  canonical id into the two adds. ChatStore.add keeps
 *  its bare "Chat not found" contract for internal
 *  callers (every turn's message writes name their
 *  chat by construction) - the seam stays as it is by
 *  design. */
export function chatRelayBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForRelay(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatRelayBlocker);
}

/** The chat gate for the chats reset door (refusal-class
 *  sweep, 2026-11-29): CLI `chats reset <id>` rode
 *  resetChatTurn with a raw id, and resetChatTurn never
 *  checks that the chat exists - it bumps the turn
 *  generation, aborts in-flight requests, deletes the
 *  claim, and cancels queued rows for whatever string it
 *  is given, then reports the counts - so an unknown id,
 *  or a real chat id typed folded (upper-case, or without
 *  its hyphens), printed the quiet no-op result
 *  (wasActive:false, cancelledQueued:0) and exited 0.
 *  Reset is the owner's emergency stop, so the miss is
 *  worse than a bare error: a folded id reads as a
 *  SUCCESSFUL stop while the real chat's turn, if one
 *  was running, keeps running untouched - and the seam
 *  is not even side-effect free on a miss, because the
 *  generation bump inserts a turn_state row for the
 *  bogus id. A wrong id and an idle chat were
 *  indistinguishable at this door. chatResetBlocker is
 *  this door's name over the chat registry's ONE
 *  source: it shares the show/read/resume/send doors'
 *  registry logic through chatRegistryBlocker so the
 *  chats doors can never drift - an exact id in ANY
 *  state reads no blocker (resolution only: what reset
 *  does with a resolved chat, including the quiet
 *  no-op for an idle one, stays resetChatTurn's own
 *  behavior, unchanged); anything else refuses BEFORE
 *  any generation is bumped, any request is aborted,
 *  any claim is touched, or any queue row is
 *  cancelled, with the value echoed and the chats named
 *  as the registry, each described ONLY by id, profile,
 *  and state via describeChat - a chat's title and
 *  message content never enter a refusal - plus a fold
 *  correction when exactly one chat id matches folded
 *  for case and separators via normalizeChatId.
 *  findChatForReset resolves an exact id or throws the
 *  blocker, and the CLI door rides the resolved
 *  canonical id into resetChatTurn. resetChatTurn
 *  keeps its contract for internal callers (the
 *  dashboard Reset POST constructs its id from the
 *  selected chat) - the seam stays as it is by design. */
export function chatResetBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForReset(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatResetBlocker);
}

/** The chat gate for the chats resend door (refusal-class
 *  sweep, 2026-11-29): CLI `chats resend <id> <item>` rode
 *  resendFailedMessage with both ids raw, and the seam
 *  conflates every miss into the one bare "Failed message
 *  not found" - its item lookup is by item id alone, and a
 *  row whose chat_id differs from the given chat reads
 *  exactly like a row that does not exist - so an unknown
 *  chat, an unknown item, an item from another chat, and a
 *  folded spelling of either all read identically, naming
 *  no registry and offering no fold correction, at the
 *  door that re-drives a failed message. Resend is a
 *  WRITE door with TWO registries: the chat resolves
 *  here, through the chats family's ONE source (the
 *  shared chatRegistryBlocker the show, read, resume,
 *  send, and reset doors ride, so the chats doors can
 *  never drift), and the item then resolves against that
 *  chat's queue registry in chat-queue.ts
 *  (resendItemBlocker / findQueueItemForResend) - the CLI
 *  door checks the chat first, then the item, and rides
 *  both resolved canonical ids into resendFailedMessage.
 *  An exact chat id in ANY state reads no blocker
 *  (resolution only: what resend does with a resolved
 *  chat and item, including "Only a failed message can
 *  be resent" for a resolved non-failed item, stays
 *  resendFailedMessage's own behavior, unchanged);
 *  anything else refuses BEFORE any item is re-queued,
 *  any drain is kicked, or any message-resent line is
 *  ledgered, with the value echoed and the chats named
 *  as the registry, each described ONLY by id, profile,
 *  and state via describeChat - a chat's title and
 *  message content never enter a refusal - plus a fold
 *  correction when exactly one chat id matches folded
 *  for case and separators via normalizeChatId.
 *  resendFailedMessage keeps its contract for internal
 *  callers (the dashboard Resend POST constructs both
 *  ids from the selected chat and bubble) - the seam
 *  stays as it is by design. */
export function chatResendBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForResend(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatResendBlocker);
}

/** The chat gate for the chats react door (refusal-class
 *  sweep, 2026-11-29): CLI `chats react <chat> <message>
 *  <emoji>` rode ChatStore.setReaction with both ids raw,
 *  then read the message back through ChatStore.messages.
 *  A bogus or folded chat id died on the bare "Chat not
 *  found" from that read-back (after setReaction had
 *  already silently matched nothing), naming no registry
 *  and offering no fold correction, at the door the owner
 *  uses to stamp or clear a reaction from the terminal.
 *  React is a WRITE door with TWO registries, mirroring
 *  resend: the chat resolves here, through the chats
 *  family's ONE source (the shared chatRegistryBlocker
 *  the show, read, resume, send, reset, and resend doors
 *  ride, so the chats doors can never drift), and the
 *  message then resolves against that chat's own
 *  messages (reactMessageBlocker / findMessageForReact
 *  below) - the CLI door checks the chat first, then the
 *  message, and rides both resolved canonical ids into
 *  setReaction. An exact chat id in ANY state reads no
 *  blocker (resolution only: what react does with a
 *  resolved chat and message, including the "Invalid
 *  reaction" answer for a bad emoji, stays setReaction's
 *  own behavior, unchanged); anything else refuses
 *  BEFORE any reaction is stamped or cleared, with the
 *  value echoed and the chats named as the registry,
 *  each described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction when
 *  exactly one chat id matches folded for case and
 *  separators via normalizeChatId. setReaction keeps
 *  its contract for internal callers (agent-turn's
 *  setReactionSafe and the dashboard badges construct
 *  their ids) - the seam stays as it is by design. */
export function chatReactBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForReact(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatReactBlocker);
}

function describeMessage(m: ChatMessage): string {
  return m.id + " (role \"" + m.role + "\")";
}
function messagesForReact(root: string, chatId: string): ChatMessage[] {
  const db = new ChatStore(root);
  try {
    if (!db.get(chatId)) return [];
    return db.messages(chatId);
  } finally { db.close(); }
}
/** The message gate for the chats react door
 *  (refusal-class sweep, 2026-11-29): the door's second
 *  registry. The chat half resolves above through the
 *  chats family's ONE source (chatReactBlocker); the
 *  message half resolves HERE, against the resolved
 *  chat's own messages - a message that exists on
 *  ANOTHER chat is not in this registry, so the seam's
 *  old silent no-op (setReaction matching nothing and
 *  the door printing {set:false, message:null} with
 *  exit 0, indistinguishable from a completed clear)
 *  becomes a refusal that names this chat's messages.
 *  An exact message id reads no blocker (resolution
 *  only: whether the emoji is a valid reaction stays
 *  setReaction's own answer for a resolved message,
 *  unchanged); anything else refuses BEFORE any
 *  reaction is stamped or cleared, with the value
 *  echoed and the chat's messages named as the
 *  registry, each described ONLY by id and role via
 *  describeMessage - a message's content is the owner's
 *  or SAM's words and never enters a refusal - plus a
 *  fold correction when exactly one of the chat's
 *  message ids matches folded for case and separators
 *  via normalizeChatId. findMessageForReact resolves an
 *  exact id or throws the blocker, and the CLI door
 *  rides the resolved canonical ids of BOTH halves into
 *  setReaction, which keeps its contract for internal
 *  callers (agent-turn and the dashboard construct
 *  their ids). */
export function reactMessageBlocker(root: string, chatId: string, value: unknown): string | null {
  const items = messagesForReact(root, chatId);
  if (typeof value === "string" && items.some(m => m.id === value)) return null;
  const registry = items.length ? items.map(describeMessage).join(", ") : "none";
  const target = typeof value === "string" ? normalizeChatId(value) : "";
  const matches = target ? items.filter(m => normalizeChatId(m.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown message \"" + String(value) + "\" for chat \"" + chatId + "\". Messages for this chat: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
export function findMessageForReact(root: string, chatId: string, messageId: string): ChatMessage {
  const found = messagesForReact(root, chatId).find(m => m.id === messageId);
  if (found) return found;
  throw new Error(reactMessageBlocker(root, chatId, messageId) ?? "Unknown message \"" + messageId + "\"");
}

/** The chat gate for the chats event door (refusal-class
 *  sweep, 2026-11-29): CLI `chats event <chat-id>` gated
 *  its agent (chatEventProfileBlocker) and its kind
 *  (teamEventKindBlocker) but rode the chat id RAW into
 *  ChatStore.addEvent, so an unknown id - or a real chat
 *  id typed folded (upper-case, or without its hyphens) -
 *  died on the bare "Chat not found" from inside the
 *  seam's transaction, echoing not even the value, naming
 *  no registry and offering no fold correction, at the
 *  door the owner uses to record a team event into a
 *  chat's thread. Event is a WRITE door: the CLI door now
 *  resolves the chat FIRST, before the agent and kind
 *  gates, through chatEventBlocker / findChatForEvent,
 *  this door's names over the chat registry's ONE source
 *  (the shared chatRegistryBlocker the show, read,
 *  resume, send, reset, resend, and react doors ride, so
 *  the chats doors can never drift), and rides the
 *  resolved canonical id into addEvent. An exact chat id
 *  in ANY state reads no blocker (resolution only: what
 *  event does with a resolved chat - the agent and kind
 *  gates, addEvent's own validation and its insert -
 *  stays exactly as it was, unchanged); anything else
 *  refuses BEFORE any event is recorded, with the value
 *  echoed and the chats named as the registry, each
 *  described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction when
 *  exactly one chat id matches folded for case and
 *  separators via normalizeChatId. addEvent keeps its
 *  bare "Chat not found" contract for internal callers
 *  (the team runtime and orchestration writers construct
 *  their chat ids) - the seam stays as it is by design. */
export function chatEventBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForEvent(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatEventBlocker);
}

/** The chat gate for the chats rename door (refusal-class
 *  sweep, 2026-11-30): CLI `chats rename <id> <title>` is
 *  the first of the chats manage doors (rename / pin /
 *  unpin / branch / archive / unarchive) the census takes
 *  up, and it rode renameManagedChat in chat-manage.ts
 *  with a raw id, so an unknown id - or a real chat id
 *  typed folded (upper-case, or without its hyphens) -
 *  died on requireManaged's bare "Chat not found: X":
 *  the value echoed, but no registry named and no fold
 *  correction offered, at the door the owner uses to
 *  retitle one of SAM's chats from the terminal. Rename
 *  is a WRITE door: a folded id read as a dead end while
 *  the retitle the owner meant never landed anywhere.
 *  chatRenameBlocker is this door's name over the chat
 *  registry's ONE source (the shared chatRegistryBlocker
 *  the show, read, resume, send, reset, resend, react,
 *  and event doors ride, so the chats doors can never
 *  drift): the CLI door resolves the chat FIRST and rides
 *  the resolved canonical id into renameManagedChat. An
 *  exact chat id in ANY state reads no blocker
 *  (resolution only: what rename does with a resolved
 *  chat - requireManaged's visitor refusal and its
 *  belongs-to refusal for a chat bound to another
 *  profile - stays the manage seam's own answers,
 *  unchanged); anything else refuses BEFORE any chat is
 *  retitled, with the value echoed and the chats named
 *  as the registry, each described ONLY by id, profile,
 *  and state via describeChat - a chat's title and
 *  message content never enter a refusal - plus a fold
 *  correction when exactly one chat id matches folded
 *  for case and separators via normalizeChatId.
 *  renameManagedChat and requireManaged keep their bare
 *  contracts for internal callers (the sam_manage_chats
 *  own tool rides them with ids from its own turn) - the
 *  seam stays as it is by design. */
export function chatRenameBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForRename(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatRenameBlocker);
}

/** The chat gate for the chats pin and unpin doors
 *  (refusal-class sweep, 2026-11-30): CLI `chats pin
 *  <id>` and `chats unpin <id>` are the next chats
 *  manage doors the census takes up after rename, and
 *  both rode pinManagedChat in chat-manage.ts with a
 *  raw id, so an unknown id - or a real chat id typed
 *  folded (upper-case, or without its hyphens) - died
 *  on requireManaged's bare "Chat not found: X": the
 *  value echoed, but no registry named and no fold
 *  correction offered, at the doors the owner uses to
 *  pin or unpin one of SAM's chats from the terminal.
 *  Pin and unpin are ONE seam with a boolean, so they
 *  share ONE gate: chatPinBlocker is these doors' name
 *  over the chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, and rename doors ride,
 *  so the chats doors can never drift): the CLI doors
 *  resolve the chat FIRST and ride the resolved
 *  canonical id into pinManagedChat. An exact chat id
 *  in ANY state reads no blocker (resolution only:
 *  what pin or unpin does with a resolved chat -
 *  requireManaged's visitor refusal and its belongs-to
 *  refusal for a chat bound to another profile - stays
 *  the manage seam's own answers, unchanged); anything
 *  else refuses BEFORE any chat is pinned or unpinned,
 *  with the value echoed and the chats named as the
 *  registry, each described ONLY by id, profile, and
 *  state via describeChat - a chat's title and message
 *  content never enter a refusal - plus a fold
 *  correction when exactly one chat id matches folded
 *  for case and separators via normalizeChatId.
 *  pinManagedChat and requireManaged keep their bare
 *  contracts for internal callers (the sam_manage_chats
 *  own tool rides them with ids from its own turn) -
 *  the seam stays as it is by design. */
export function chatPinBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForPin(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatPinBlocker);
}

/** The chat gate for the chats branch door
 *  (refusal-class sweep, 2026-11-30): CLI `chats branch
 *  <id> <title>` is the next chats manage door the
 *  census takes up after pin/unpin, and it rode
 *  branchManagedChat in chat-manage.ts with a raw id,
 *  so an unknown id - or a real chat id typed folded
 *  (upper-case, or without its hyphens) - died on
 *  requireManaged's bare "Chat not found: X": the
 *  value echoed, but no registry named and no fold
 *  correction offered, at the door the owner uses to
 *  branch one of SAM's chats from the terminal.
 *  Branch is a WRITE door: a folded id read as a dead
 *  end while the branch the owner meant never landed
 *  anywhere. chatBranchBlocker is this door's name
 *  over the chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, rename, and pin doors
 *  ride, so the chats doors can never drift): the CLI
 *  door resolves the chat FIRST and rides the resolved
 *  canonical id into branchManagedChat. An exact chat
 *  id in ANY state reads no blocker (resolution only:
 *  what branch does with a resolved chat -
 *  requireManaged's visitor refusal and its belongs-to
 *  refusal for a chat bound to another profile - stays
 *  the manage seam's own answers, unchanged); anything
 *  else refuses BEFORE any chat is branched, with the
 *  value echoed and the chats named as the registry,
 *  each described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction when
 *  exactly one chat id matches folded for case and
 *  separators via normalizeChatId. branchManagedChat
 *  and requireManaged keep their bare contracts for
 *  internal callers (the sam_manage_chats own tool
 *  rides them with ids from its own turn) - the seam
 *  stays as it is by design. */
export function chatBranchBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForBranch(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatBranchBlocker);
}

/** The chat gate for the chats archive and unarchive
 *  doors (refusal-class sweep, 2026-11-30): CLI `chats
 *  archive <id>` and `chats unarchive <id>` are the
 *  last chats manage doors the census takes up, and
 *  both rode archiveManagedChat / unarchiveManagedChat
 *  in chat-manage.ts with a raw id, so an unknown id -
 *  or a real chat id typed folded (upper-case, or
 *  without its hyphens) - died on requireManaged's
 *  bare "Chat not found: X": the value echoed, but no
 *  registry named and no fold correction offered, at
 *  the doors the owner uses to retire or restore one
 *  of SAM's chats from the terminal. Archive and
 *  unarchive are ONE seam over the archived flag, so
 *  they share ONE gate: chatArchiveBlocker is these
 *  doors' name over the chat registry's ONE source
 *  (the shared chatRegistryBlocker the show, read,
 *  resume, send, reset, resend, react, event, rename,
 *  pin, and branch doors ride, so the chats doors can
 *  never drift): the CLI doors resolve the chat FIRST
 *  and ride the resolved canonical id into
 *  archiveManagedChat / unarchiveManagedChat. An exact
 *  chat id in ANY state reads no blocker (resolution
 *  only: what archive or unarchive does with a
 *  resolved chat - requireManaged's visitor refusal
 *  and its belongs-to refusal for a chat bound to
 *  another profile - stays the manage seam's own
 *  answers, unchanged); anything else refuses BEFORE
 *  any chat is archived or unarchived, with the value
 *  echoed and the chats named as the registry, each
 *  described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction when
 *  exactly one chat id matches folded for case and
 *  separators via normalizeChatId.
 *  archiveManagedChat, unarchiveManagedChat, and
 *  requireManaged keep their bare contracts for
 *  internal callers (the sam_manage_chats own tool and
 *  the chat organize pass ride them with ids from
 *  their own turns) - the seam stays as it is by
 *  design. With this gate the chats manage family
 *  (rename / pin / unpin / branch / archive /
 *  unarchive) is fully gated at the CLI door. */
export function chatArchiveBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForArchive(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatArchiveBlocker);
}
/** The chat gate for the actions list --chat filter door
 *  (refusal-class sweep, 2026-11-30): CLI `actions list
 *  --chat <id>` rode actionsView in cli-views.ts with a
 *  raw id, so an unknown id - or a real chat id typed
 *  folded (upper-case, or without its hyphens) - read as
 *  a silent empty list with exit 0, byte-identical to a
 *  registered chat that genuinely proposed nothing on
 *  the ONE gate, at the door the owner uses to audit
 *  what one conversation put up for approval, beside
 *  its gated --actor sibling. chatActionsListBlocker is
 *  this door's name over the chat registry's ONE source
 *  (the shared chatRegistryBlocker the show, read,
 *  resume, send, reset, resend, react, event, rename,
 *  pin, branch, and archive doors ride, so the doors
 *  can never drift): the CLI door resolves a GIVEN
 *  --chat FIRST and reads only the resolved canonical
 *  id. An exact chat id in ANY state reads no blocker
 *  (chats are never hard-deleted, only archived, and
 *  the registry reads includeArchived, so a card bound
 *  to an archived chat stays filterable and no stored
 *  chatId is phantomed out); anything else refuses
 *  before anything is listed, with the value echoed
 *  and the chats named as the registry, each described
 *  ONLY by id, profile, and state via describeChat - a
 *  chat's title and message content never enter a
 *  refusal - plus a fold correction when exactly one
 *  chat id matches folded for case and separators via
 *  normalizeChatId. findChatForActionsList resolves an
 *  exact id or throws the blocker. ChatStore keeps its
 *  contracts for internal callers - the seam stays as
 *  it is by design. */
export function chatActionsListBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForActionsList(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatActionsListBlocker);
}
/** The chat gate for the actions propose --chat stamp
 *  door (refusal-class sweep, 2026-12-01): CLI `actions
 *  propose` gates its profile through
 *  actionProfileBlocker and its kind through
 *  actionKindBlocker, but its --chat option passed the
 *  raw id straight into proposeAction, which stamps
 *  input.chatId unchecked - so a phantom chat id, or a
 *  real chat id typed folded (upper-case, or without
 *  its hyphens), was stamped verbatim onto a pending
 *  card, exit 0 (scratch proof 2026-12-01: --chat
 *  nosuchchat and the folded form of a planted chat
 *  both proposed, both stamped as typed). Every read
 *  door matches the exact id (chatView, the actions
 *  list --chat filter, the dashboard card thread), so
 *  a phantom stamp orphans the card from every chat -
 *  it waits on the ONE gate with no thread to render
 *  in - and a folded stamp silently detaches the card
 *  from the very chat it was proposed for, at the door
 *  whose sibling list --chat refuses to even read
 *  under those forms. chatActionsProposeBlocker is
 *  this door's name over the chat registry's ONE
 *  source (the shared chatRegistryBlocker the show,
 *  read, resume, send, reset, resend, react, event,
 *  rename, pin, branch, archive, relay, and actions
 *  list doors ride, so the doors can never drift): the
 *  CLI door resolves a GIVEN --chat FIRST (after the
 *  profile and kind gates, before proposeAction) and
 *  rides only the resolved canonical id into the
 *  stamp. An exact chat id in ANY state reads no
 *  blocker (chats are never hard-deleted, only
 *  archived, and the registry reads includeArchived,
 *  so a card may still be stamped for an archived chat
 *  and no stored chatId is phantomed out); anything
 *  else refuses before anything is proposed, with the
 *  value echoed and the chats named as the registry,
 *  each described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction when
 *  exactly one chat id matches folded for case and
 *  separators via normalizeChatId.
 *  findChatForActionsPropose resolves an exact id or
 *  throws the blocker. proposeAction keeps its
 *  permissive contract for internal callers (the chat
 *  tool, corrections, notes, the coding / engine push
 *  doors, and the reproposal seam all name their chat
 *  by construction from a registry record) - the seam
 *  stays as it is by design. */
export function chatActionsProposeBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForActionsPropose(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatActionsProposeBlocker);
}
/** The chat gate for the engine propose --chat stamp
 *  door (refusal-class sweep, 2026-12-01): CLI `engine
 *  propose` gates its acting profile through
 *  engineProfileBlocker, but its --chat option (a
 *  required option on this door - "Chat the run reports
 *  back into") passed the raw id straight into
 *  proposeAction, which stamps input.chatId unchecked -
 *  so a phantom chat id, or a real chat id typed folded
 *  (upper-case, or without its hyphens), was stamped
 *  verbatim onto a pending engine card, exit 0 (scratch
 *  proof 2026-12-01: --chat nosuchchat and the folded
 *  form of a planted chat both proposed, both stamped
 *  as typed). Every read door matches the exact id
 *  (chatView, the actions list --chat filter, the
 *  dashboard card thread), so a phantom stamp orphans
 *  the card from every chat - it waits on the ONE gate
 *  with no thread to render in, and on approval the
 *  engine run it queues reports back into a chat that
 *  does not exist - and a folded stamp silently
 *  detaches the card from the very chat it was proposed
 *  for, at the door whose sibling engine list --chat
 *  refuses to even read under those forms.
 *  chatEngineProposeBlocker is this door's name over
 *  the chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, rename, pin, branch,
 *  archive, relay, actions list, actions propose, and
 *  engine list doors ride, so the doors can never
 *  drift): the CLI door resolves a GIVEN --chat FIRST
 *  (after the profile gate, before proposeAction) and
 *  rides only the resolved canonical id into the
 *  stamp. An exact chat id in ANY state reads no
 *  blocker (chats are never hard-deleted, only
 *  archived, and the registry reads includeArchived,
 *  so a card may still be stamped for an archived chat
 *  and no stored chatId is phantomed out); anything
 *  else refuses before anything is proposed, with the
 *  value echoed and the chats named as the registry,
 *  each described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction when
 *  exactly one chat id matches folded for case and
 *  separators via normalizeChatId.
 *  findChatForEnginePropose resolves an exact id or
 *  throws the blocker. proposeAction keeps its
 *  permissive contract for internal callers (the chat
 *  tool, corrections, notes, the coding / engine push
 *  doors, and the reproposal seam all name their chat
 *  by construction from a registry record) - the seam
 *  stays as it is by design. */
export function chatEngineProposeBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForEnginePropose(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatEngineProposeBlocker);
}
/** The chat gate for the delegate --chat stamp door
 *  (refusal-class sweep, 2026-12-01): CLI `delegate`
 *  gates its acting profile through
 *  delegateProfileBlocker, but its --chat option (the
 *  chat that receives the branch, diff stat, and test
 *  result) passed the raw id into BOTH proposeDelegation
 *  and the proposeAction callback that stamps the
 *  delegation's card. Unlike the actions and engine
 *  propose doors, the raw id could not stamp silently
 *  here: proposeDelegation checks the id itself, deep
 *  inside the call, AFTER validateDelegateSpec has run
 *  the repo, branch, prompt, and operative-binary
 *  checks - but its refusals are the bare seam's own
 *  words, not the registry's: a non-UUID name and a
 *  real id typed without its hyphens die on "Invalid
 *  chat id" (the value not even echoed, no registry
 *  named, no fold correction), and a UUID-shaped
 *  phantom or an upper-case fold dies on "Unknown
 *  chat: <id>" (the registry never named, no fold
 *  correction), so the owner cannot tell a typo from a
 *  missing chat and gets no path back to the real id
 *  (scratch proof 2026-12-01: all four forms exited 1
 *  on those two bare lines; the exact id proposed and
 *  stamped canonically). chatDelegateBlocker is this
 *  door's name over the chat registry's ONE source
 *  (the shared chatRegistryBlocker the show, read,
 *  resume, send, reset, resend, react, event, rename,
 *  pin, branch, archive, relay, actions list, actions
 *  propose, engine propose, and engine list doors
 *  ride, so the doors can never drift): the CLI door
 *  resolves a GIVEN --chat FIRST (after the profile
 *  gate, before proposeDelegation runs any spec
 *  validation) and rides only the resolved canonical
 *  id into both the delegation and its card's stamp.
 *  An exact chat id in ANY state reads no blocker
 *  (chats are never hard-deleted, only archived, and
 *  the registry reads includeArchived, so a delegation
 *  may still report into an archived chat and no
 *  stored chatId is phantomed out); anything else
 *  refuses before anything is proposed, with the
 *  value echoed and the chats named as the registry,
 *  each described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction when
 *  exactly one chat id matches folded for case and
 *  separators via normalizeChatId.
 *  findChatForDelegate resolves an exact id or throws
 *  the blocker. proposeDelegation keeps its own bare
 *  chat check and proposeAction its permissive
 *  contract for internal callers (the approved
 *  execution path and the chat tool name their chat by
 *  construction from a registry record) - those seams
 *  stay as they are by design; the gate lives at the
 *  CLI door. */
export function chatDelegateBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForDelegate(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatDelegateBlocker);
}
/** The chat gate for the corrections check --chat stamp
 *  door (refusal-class sweep, 2026-12-01): CLI
 *  `corrections check` gates its profile through
 *  correctionProfileBlocker, but its --chat option (the
 *  chat the correction came from, stamped on the pending
 *  law proposal so the card renders in that thread)
 *  passed the raw id into proposeCorrection, which hands
 *  it to proposeAction unchecked - so a phantom chat id
 *  and every folded form of a real one were stamped
 *  verbatim onto a pending law card, exit 0 (scratch
 *  proof 2026-12-01: --chat nosuchchat proposed a card
 *  stamped nosuchchat, and the upper-case hyphenless
 *  fold of a planted chat proposed a second card
 *  stamped folded). Every read door matches the exact
 *  id (chatView, the actions list --chat filter, the
 *  dashboard card thread), so a phantom stamp orphans
 *  the card from every chat - the owner approves a law
 *  with no thread showing where the correction was
 *  spoken - and a folded stamp silently detaches the
 *  card from the chat the correction actually came
 *  from, while the gated actions list --chat door
 *  refuses to even read under those forms.
 *  chatCorrectionsCheckBlocker is this door's name over
 *  the chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, rename, pin, branch,
 *  archive, relay, actions list, actions propose,
 *  engine propose, delegate, and engine list doors
 *  ride, so the doors can never drift): the CLI door
 *  resolves a GIVEN --chat FIRST (after the profile
 *  gate, before the text is even detected) and rides
 *  only the resolved canonical id into
 *  proposeCorrection's stamp; no --chat keeps the
 *  standing unstamped proposal. An exact chat id in
 *  ANY state reads no blocker (chats are never
 *  hard-deleted, only archived, and the registry reads
 *  includeArchived, so a correction may still be
 *  stamped for an archived chat and no stored chatId
 *  is phantomed out); anything else refuses before
 *  anything is proposed, with the value echoed and the
 *  chats named as the registry, each described ONLY by
 *  id, profile, and state via describeChat - a chat's
 *  title and message content never enter a refusal -
 *  plus a fold correction when exactly one chat id
 *  matches folded for case and separators via
 *  normalizeChatId. findChatForCorrectionsCheck
 *  resolves an exact id or throws the blocker.
 *  proposeCorrection keeps its permissive contract for
 *  internal callers (the live turn, consolidation, and
 *  the eval battery name their chat by construction
 *  from a registry record) - the seam stays as it is
 *  by design; the gate lives at the CLI door. */
export function chatCorrectionsCheckBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForCorrectionsCheck(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatCorrectionsCheckBlocker);
}
/** The chat gate for the background handoff --chat queue
 *  door (refusal-class sweep, 2026-12-01): CLI
 *  `background handoff` gates its actor through
 *  backgroundProfileBlocker, but its --chat option (the
 *  chat the queued task reports back into) passed the
 *  raw id into queueBackgroundTask, whose only chat
 *  check is ChatStore.messages inside the seam - which
 *  throws the bare "Chat not found", the value not even
 *  echoed, naming no registry and offering no fold
 *  correction (scratch proof 2026-12-01: --chat
 *  nosuchchat and the upper-case hyphenless fold of a
 *  planted chat both exited 1 on that bare line, while
 *  the exact id queued cleanly). So a typo and a missing
 *  chat read identically at the door that queues work to
 *  report back into a chat, and there is no path back to
 *  the real id, while the gated background list --chat
 *  door refuses to even read under those forms.
 *  chatBackgroundHandoffBlocker is this door's name over
 *  the chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, rename, pin, branch,
 *  archive, relay, actions list, actions propose,
 *  engine propose, delegate, corrections check, and
 *  background list doors ride, so the doors can never
 *  drift): the CLI door resolves --chat FIRST (after
 *  the profile gate, before queueBackgroundTask) and
 *  rides only the resolved canonical id into the queued
 *  task. An exact chat id in ANY state reads no blocker
 *  (chats are never hard-deleted, only archived, and the
 *  registry reads includeArchived, so a task may still
 *  be queued for an archived chat and no stored chatId
 *  is phantomed out); anything else refuses before
 *  anything is queued, with the value echoed and the
 *  chats named as the registry, each described ONLY by
 *  id, profile, and state via describeChat - a chat's
 *  title and message content never enter a refusal -
 *  plus a fold correction when exactly one chat id
 *  matches folded for case and separators via
 *  normalizeChatId. findChatForBackgroundHandoff
 *  resolves an exact id or throws the blocker.
 *  queueBackgroundTask keeps its bare contract for
 *  internal callers (the sam_handoff_task chat tool
 *  names its chat by construction from a registry
 *  record) - the seam stays as it is by design; the
 *  gate lives at the CLI door. */
export function chatBackgroundHandoffBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForBackgroundHandoff(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatBackgroundHandoffBlocker);
}
/** The chat gate for the coding queue --chat door
 *  (refusal-class sweep, 2026-12-01): CLI `coding queue`
 *  gates its acting profile through codingProfileBlocker,
 *  but its --chat option (the chat the queued task
 *  reports back into) passed the raw id into
 *  queueCodingTask, whose only chat check is
 *  ChatStore.messages near the END of the seam - after
 *  the actor, spec, code-root, and git-tree checks -
 *  which throws the bare "Chat not found", the value not
 *  even echoed, naming no registry and offering no fold
 *  correction (scratch proof 2026-12-01: --chat
 *  nosuchchat and the upper-case hyphenless fold of a
 *  planted chat both exited 1 on that bare line, while
 *  the exact id queued cleanly). So a typo and a missing
 *  chat read identically at the door that queues coding
 *  work to report back into a chat, and on an install
 *  with no code root the same bad id dies even earlier
 *  on the code-root refusal, so the refusal a bad --chat
 *  gets depends on unrelated install state.
 *  chatCodingQueueBlocker is this door's name over the
 *  chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, rename, pin, branch,
 *  archive, relay, actions list, actions propose,
 *  engine propose, delegate, corrections check,
 *  background handoff, and background list doors ride,
 *  so the doors can never drift): the CLI door resolves
 *  --chat FIRST (after the profile gate, before
 *  queueCodingTask and its code-root and git checks)
 *  and rides only the resolved canonical id into the
 *  queued task. An exact chat id in ANY state reads no
 *  blocker (chats are never hard-deleted, only archived,
 *  and the registry reads includeArchived, so a task may
 *  still be queued for an archived chat and no stored
 *  chatId is phantomed out); anything else refuses
 *  before anything is queued, with the value echoed and
 *  the chats named as the registry, each described ONLY
 *  by id, profile, and state via describeChat - a chat's
 *  title and message content never enter a refusal -
 *  plus a fold correction when exactly one chat id
 *  matches folded for case and separators via
 *  normalizeChatId. findChatForCodingQueue resolves an
 *  exact id or throws the blocker. queueCodingTask
 *  keeps its bare contract for internal callers (the
 *  sam_coding_task chat tool names its chat by
 *  construction from a registry record, and the
 *  self-work bridge queues into a chat it creates in
 *  the same act) - the seam stays as it is by design; the
 *  gate lives at the CLI door. */
export function chatCodingQueueBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForCodingQueue(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatCodingQueueBlocker);
}
/** The chat gate for the engine queue --chat door
 *  (refusal-class sweep, 2026-12-01): CLI `engine queue`
 *  gates its acting profile through engineProfileBlocker,
 *  but its --chat option (the chat the queued run reports
 *  back into) passed the raw id into queueEngineTask,
 *  whose only chat check is ChatStore.messages near the
 *  END of the seam - after the actor, spec, and
 *  validateEngineDetail's code-root, git-tree, and
 *  engine-installed checks - which throws the bare
 *  "Chat not found", the value not even echoed, naming
 *  no registry and offering no fold correction (scratch
 *  proof 2026-12-01: --chat nosuchchat and the upper-case
 *  hyphenless fold of a planted chat both exited 1 on
 *  that bare line, while the exact id queued cleanly).
 *  So a typo and a missing chat read identically at the
 *  door that queues engine work to report back into a
 *  chat, and on an install with no code root or no engine
 *  the same bad id dies even earlier on those refusals,
 *  so the refusal a bad --chat gets depends on unrelated
 *  install state. This is the delegate / background
 *  handoff / coding queue shape (a late, bare refusal),
 *  not the silent-stamp shape. chatEngineQueueBlocker
 *  is this door's name over the chat registry's ONE
 *  source (the shared chatRegistryBlocker the show,
 *  read, resume, send, reset, resend, react, event,
 *  rename, pin, branch, archive, relay, actions list,
 *  actions propose, engine propose, delegate,
 *  corrections check, background handoff, coding queue,
 *  and background list doors ride, so the doors can
 *  never drift): the CLI door resolves --chat FIRST
 *  (after the profile gate, before queueEngineTask and
 *  its code-root, git, and engine checks) and rides
 *  only the resolved canonical id into the queued task.
 *  An exact chat id in ANY state reads no blocker
 *  (chats are never hard-deleted, only archived, and
 *  the registry reads includeArchived, so a run may
 *  still be queued for an archived chat and no stored
 *  chatId is phantomed out); anything else refuses
 *  before anything is queued, with the value echoed and
 *  the chats named as the registry, each described ONLY
 *  by id, profile, and state via describeChat - a chat's
 *  title and message content never enter a refusal -
 *  plus a fold correction when exactly one chat id
 *  matches folded for case and separators via
 *  normalizeChatId. findChatForEngineQueue resolves an
 *  exact id or throws the blocker. queueEngineTask
 *  keeps its bare contract for internal callers (the
 *  ONE gate's approved engine execution queues through
 *  that seam naming its chat by construction from the
 *  proposal record, and actions.ts re-validates through
 *  queueEngineTask itself) - the seam stays as it is by
 *  design; the gate lives at the CLI door. */
export function chatEngineQueueBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForEngineQueue(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatEngineQueueBlocker);
}
/** The chat gate for the parallel queue --chat door
 *  (refusal-class sweep, 2026-12-01): CLI `parallel queue`
 *  gates its acting profile through parallelProfileBlocker,
 *  but its --chat option (the chat the queued job reports
 *  back into) passed the raw id into queueParallelJob,
 *  whose only chat check is ChatStore.messages near the
 *  END of the seam - after the actor, spec, code-root,
 *  git-tree, HEAD, slice, and engine-installed checks -
 *  which throws the bare "Chat not found", the value not
 *  even echoed, naming no registry and offering no fold
 *  correction (scratch proof 2026-12-01: --chat
 *  nosuchchat and the upper-case hyphenless fold of a
 *  planted chat both exited 1 on that bare line, while
 *  the exact id queued cleanly). So a typo and a missing
 *  chat read identically at the door that queues parallel
 *  work to report back into a chat, and on an install
 *  with no code root or no engine the same bad id dies
 *  even earlier on those refusals, so the refusal a bad
 *  --chat gets depends on unrelated install state. This
 *  is the delegate / background handoff / coding queue /
 *  engine queue shape (a late, bare refusal), not the
 *  silent-stamp shape. chatParallelQueueBlocker is this
 *  door's name over the chat registry's ONE source (the
 *  shared chatRegistryBlocker the show, read, resume,
 *  send, reset, resend, react, event, rename, pin,
 *  branch, archive, relay, actions list, actions
 *  propose, engine propose, delegate, corrections
 *  check, background handoff, coding queue, engine
 *  queue, and background list doors ride, so the doors
 *  can never drift): the CLI door resolves --chat FIRST
 *  (after the profile gate, before queueParallelJob and
 *  its code-root, git, HEAD, slice, and engine checks)
 *  and rides only the resolved canonical id into the
 *  queued job. An exact chat id in ANY state reads no
 *  blocker (chats are never hard-deleted, only archived,
 *  and the registry reads includeArchived, so a job may
 *  still be queued for an archived chat and no stored
 *  chatId is phantomed out); anything else refuses
 *  before anything is queued, with the value echoed and
 *  the chats named as the registry, each described ONLY
 *  by id, profile, and state via describeChat - a chat's
 *  title and message content never enter a refusal -
 *  plus a fold correction when exactly one chat id
 *  matches folded for case and separators via
 *  normalizeChatId. findChatForParallelQueue resolves an
 *  exact id or throws the blocker. queueParallelJob
 *  keeps its bare contract for internal callers (the
 *  sam_parallel_task chat tool names its chat by
 *  construction from a registry record) - the seam stays
 *  as it is by design; the gate lives at the CLI door. */
export function chatParallelQueueBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForParallelQueue(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatParallelQueueBlocker);
}
/** The chat gate for the subagent spawn --chat door
 *  (refusal-class sweep, 2026-12-01): CLI `subagent spawn`
 *  gates its acting profile through subagentProfileBlocker
 *  and its --tools through subagentToolBlocker, but its
 *  --chat option (the chat the spawned helper's result is
 *  delivered into) passed the raw id into spawnSubagent,
 *  whose only chat check is ChatStore.get inside
 *  openSubagent - after the prompt, profile, parent,
 *  depth, concurrency, tool-narrowing, and budget checks -
 *  which throws the bare "Unknown chat", the value not
 *  even echoed, naming no registry and offering no fold
 *  correction (scratch proof 2026-12-01: --chat nosuchchat
 *  and the upper-case hyphenless fold of a planted chat
 *  both exited 1 on that bare line, and no helper was
 *  recorded for either). So a typo and a missing chat read
 *  identically at the door that hires a helper to report
 *  back into a chat. This is the queue-enqueue shape (a
 *  late, bare refusal), not the silent-stamp shape.
 *  chatSubagentSpawnBlocker is this door's name over the
 *  chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, rename, pin, branch,
 *  archive, relay, actions list, actions propose, engine
 *  propose, delegate, corrections check, background
 *  handoff, coding queue, engine queue, parallel queue,
 *  and background list doors ride, so the doors can
 *  never drift): the CLI door resolves a GIVEN --chat
 *  FIRST (after the profile and tool gates, before
 *  spawnSubagent) and rides only the resolved canonical
 *  id into the spawn. An exact chat id in ANY state reads
 *  no blocker (chats are never hard-deleted, only
 *  archived, and the registry reads includeArchived, so
 *  a helper may still be spawned for an archived chat
 *  and no stored chatId is phantomed out); anything else
 *  refuses before anything spawns, with the value echoed
 *  and the chats named as the registry, each described
 *  ONLY by id, profile, and state via describeChat - a
 *  chat's title and message content never enter a
 *  refusal - plus a fold correction when exactly one
 *  chat id matches folded for case and separators via
 *  normalizeChatId. findChatForSubagentSpawn resolves an
 *  exact id or throws the blocker. spawnSubagent keeps
 *  its bare contract for internal callers (the
 *  sam_spawn_subagent chat tool names its chat by
 *  construction from the speaking chat) - the seam stays
 *  as it is by design; the gate lives at the CLI door. */
export function chatSubagentSpawnBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForSubagentSpawn(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatSubagentSpawnBlocker);
}
/** The chat gate for the team run --chat door
 *  (refusal-class sweep, 2026-12-01): CLI `team run`'s
 *  legacy research exchange passed --chat (the chat the
 *  research and QA events are recorded into) raw into
 *  runResearchTeam, behind the branch's model endpoint /
 *  SAM_MODEL / web-key checks, and the seam's only chat
 *  check is ChatStore.messages near its head, which
 *  throws the bare "Chat not found", the value not even
 *  echoed, naming no registry and offering no fold
 *  correction (scratch proof 2026-12-01: --chat
 *  nosuchchat and the upper-case hyphenless fold of a
 *  planted chat both exited 1 on that bare line once the
 *  model env was set, and with no model env the same bad
 *  id died even earlier on "Configure model endpoint and
 *  SAM_MODEL"). So a typo and a missing chat read
 *  identically at the door that runs the research
 *  exchange into a chat, and the refusal a bad --chat
 *  gets depends on unrelated install state. This is the
 *  queue-enqueue shape (a late, bare refusal), not the
 *  silent-stamp shape. chatTeamRunBlocker is this door's
 *  name over the chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, rename, pin, branch,
 *  archive, relay, actions list, actions propose, engine
 *  propose, delegate, corrections check, background
 *  handoff, coding queue, engine queue, parallel queue,
 *  subagent spawn, and background list doors ride, so
 *  the doors can never drift): the CLI door resolves
 *  --chat FIRST in the legacy branch (after the
 *  --chat/--objective/--live presence check, before the
 *  model endpoint, model, and web-key checks and before
 *  runResearchTeam) and rides only the resolved
 *  canonical id into the exchange. An exact chat id in
 *  ANY state reads no blocker (chats are never
 *  hard-deleted, only archived, and the registry reads
 *  includeArchived, so an exchange may still run into an
 *  archived chat and no stored chatId is phantomed out);
 *  anything else refuses before anything runs, with the
 *  value echoed and the chats named as the registry,
 *  each described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction when
 *  exactly one chat id matches folded for case and
 *  separators via normalizeChatId. findChatForTeamRun
 *  resolves an exact id or throws the blocker.
 *  runResearchTeam keeps its bare contract for internal
 *  callers (it has no other caller today; a future
 *  internal caller names its chat by construction) -
 *  the seam stays as it is by design; the gate lives at
 *  the CLI door. */
export function chatTeamRunBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForTeamRun(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatTeamRunBlocker);
}
/** The chat gate for the background list --chat filter
 *  door (refusal-class sweep, 2026-11-30): CLI
 *  `background list --chat <id>` filtered
 *  listBackgroundTasks in the CLI door itself with a raw
 *  id, so an unknown id - or a real chat id typed folded
 *  (upper-case, or without its hyphens) - read as a
 *  silent empty list with exit 0, byte-identical to a
 *  registered chat that genuinely handed off nothing, at
 *  the door the owner uses to audit what work one
 *  conversation handed to the legs (live proof
 *  2026-11-30: the live background store holds no tasks
 *  at all, and --chat deadbeef-0000, the upper-case form
 *  of live chat 447baf8d, and that exact chat all
 *  printed [] with exit 0). chatBackgroundListBlocker
 *  is this door's name over the chat registry's ONE
 *  source (the shared chatRegistryBlocker the show,
 *  read, resume, send, reset, resend, react, event,
 *  rename, pin, branch, archive, and actions list doors
 *  ride, so the doors can never drift): the CLI door
 *  resolves a GIVEN --chat FIRST and reads only the
 *  resolved canonical id. The writer set is graded:
 *  every stored task's chatId was validated at queue
 *  time (queueBackgroundTask rides ChatStore.messages,
 *  which throws for an unknown chat; the
 *  sam_handoff_task chat tool names its chat by
 *  construction), and chats are never hard-deleted,
 *  only archived, with the registry reading
 *  includeArchived - so an exact chat id in ANY state
 *  reads no blocker and no stored chatId is phantomed
 *  out; anything else refuses before anything is
 *  listed, with the value echoed and the chats named as
 *  the registry, each described ONLY by id, profile,
 *  and state via describeChat - a chat's title and
 *  message content never enter a refusal - plus a fold
 *  correction when exactly one chat id matches folded
 *  for case and separators via normalizeChatId.
 *  findChatForBackgroundList resolves an exact id or
 *  throws the blocker. ChatStore keeps its contracts
 *  for internal callers - the seam stays as it is by
 *  design. */
export function chatBackgroundListBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForBackgroundList(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatBackgroundListBlocker);
}
/** The chat gate for the coding list --chat filter
 *  door (refusal-class sweep, 2026-11-30): CLI
 *  `coding list --chat <id>` filtered listCodingTasks
 *  in the CLI door itself with a raw id, so an unknown
 *  id - or a real chat id typed folded (upper-case, or
 *  without its hyphens) - read as a silent empty list
 *  with exit 0, byte-identical to a registered chat
 *  that genuinely queued no coding work, at the door
 *  the owner uses to audit what coding one
 *  conversation set running (live proof 2026-11-30:
 *  the live coding store holds 13 tasks, 1 of them
 *  under live chat 447baf8d, and --chat deadbeef-0000
 *  and the upper-case form of 447baf8d both printed []
 *  with exit 0 - the folded form of a chat that HAS a
 *  task read as that chat having queued nothing).
 *  chatCodingListBlocker is this door's name over the
 *  chat registry's ONE source (the shared
 *  chatRegistryBlocker the show, read, resume, send,
 *  reset, resend, react, event, rename, pin, branch,
 *  archive, actions list, and background list doors
 *  ride, so the doors can never drift): the CLI door
 *  resolves a GIVEN --chat FIRST and reads only the
 *  resolved canonical id. The writer set is graded:
 *  every stored task's chatId was validated at queue
 *  time (queueCodingTask rides ChatStore.messages,
 *  which throws for an unknown chat; the
 *  sam_coding_task chat tool and the self-work bridge
 *  name their chat by construction), and chats are
 *  never hard-deleted, only archived, with the
 *  registry reading includeArchived - so an exact
 *  chat id in ANY state reads no blocker and no
 *  stored chatId is phantomed out; anything else
 *  refuses before anything is listed, with the value
 *  echoed and the chats named as the registry, each
 *  described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction
 *  when exactly one chat id matches folded for case
 *  and separators via normalizeChatId.
 *  findChatForCodingList resolves an exact id or
 *  throws the blocker. ChatStore keeps its contracts
 *  for internal callers - the seam stays as it is by
 *  design. */
export function chatCodingListBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForCodingList(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatCodingListBlocker);
}
/** The chat gate for the engine list --chat filter
 *  door (refusal-class sweep, 2026-11-30): CLI
 *  `engine list --chat <id>` filtered listEngineTasks
 *  in the CLI door itself with a raw id, so an unknown
 *  id - or a real chat id typed folded (upper-case, or
 *  without its hyphens) - read as a silent empty list
 *  with exit 0, byte-identical to a registered chat
 *  that genuinely queued no engine run, at the door
 *  the owner uses to audit what engine work one
 *  conversation set running (live proof 2026-11-30:
 *  the live engine store holds no tasks at all, and
 *  --chat deadbeef-0000, the upper-case form of live
 *  chat 447baf8d, and that exact chat all printed []
 *  with exit 0 - a mistyped id and a true empty read
 *  are indistinguishable there). chatEngineListBlocker
 *  is this door's name over the chat registry's ONE
 *  source (the shared chatRegistryBlocker the show,
 *  read, resume, send, reset, resend, react, event,
 *  rename, pin, branch, archive, actions list,
 *  background list, and coding list doors ride, so
 *  the doors can never drift): the CLI door resolves
 *  a GIVEN --chat FIRST and reads only the resolved
 *  canonical id. The writer set is graded: every
 *  stored task's chatId was validated at queue time
 *  (queueEngineTask rides ChatStore.messages, which
 *  throws for an unknown chat; the ONE gate's approved
 *  engine execution queues through that same door,
 *  naming its chat by construction), and chats are
 *  never hard-deleted, only archived, with the
 *  registry reading includeArchived - so an exact
 *  chat id in ANY state reads no blocker and no
 *  stored chatId is phantomed out; anything else
 *  refuses before anything is listed, with the value
 *  echoed and the chats named as the registry, each
 *  described ONLY by id, profile, and state via
 *  describeChat - a chat's title and message content
 *  never enter a refusal - plus a fold correction
 *  when exactly one chat id matches folded for case
 *  and separators via normalizeChatId.
 *  findChatForEngineList resolves an exact id or
 *  throws the blocker. ChatStore keeps its contracts
 *  for internal callers - the seam stays as it is by
 *  design. */
export function chatEngineListBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForEngineList(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatEngineListBlocker);
}
/** The chat gate for the parallel list --chat filter
 *  door (refusal-class sweep, 2026-11-30): CLI
 *  `parallel list --chat <id>` filtered
 *  listParallelJobs in the CLI door itself with a raw
 *  id, so an unknown id - or a real chat id typed
 *  folded (upper-case, or without its hyphens) - read
 *  as a silent empty list with exit 0, byte-identical
 *  to a registered chat that genuinely queued no
 *  parallel job, at the door the owner uses to audit
 *  what parallel work one conversation set running
 *  (live proof 2026-11-30: the live parallel store
 *  holds no jobs at all, and --chat deadbeef-0000,
 *  the upper-case form of live chat 447baf8d, and
 *  that exact chat all printed [] with exit 0 - a
 *  mistyped id and a true empty read are
 *  indistinguishable there). chatParallelListBlocker
 *  is this door's name over the chat registry's ONE
 *  source (the shared chatRegistryBlocker the show,
 *  read, resume, send, reset, resend, react, event,
 *  rename, pin, branch, archive, actions list,
 *  background list, coding list, and engine list
 *  doors ride, so the doors can never drift): the CLI
 *  door resolves a GIVEN --chat FIRST and reads only
 *  the resolved canonical id. The writer set is
 *  graded: every stored job's chatId was validated
 *  at queue time (queueParallelJob rides
 *  ChatStore.messages, which throws for an unknown
 *  chat; the sam_parallel_task chat tool names its
 *  chat by construction), and chats are never
 *  hard-deleted, only archived, with the registry
 *  reading includeArchived - so an exact chat id in
 *  ANY state reads no blocker and no stored chatId
 *  is phantomed out; anything else refuses before
 *  anything is listed, with the value echoed and the
 *  chats named as the registry, each described ONLY
 *  by id, profile, and state via describeChat - a
 *  chat's title and message content never enter a
 *  refusal - plus a fold correction when exactly one
 *  chat id matches folded for case and separators
 *  via normalizeChatId. findChatForParallelList
 *  resolves an exact id or throws the blocker.
 *  ChatStore keeps its contracts for internal
 *  callers - the seam stays as it is by design. */
export function chatParallelListBlocker(root: string, value: unknown): string | null {
  return chatRegistryBlocker(root, value);
}
export function findChatForParallelList(root: string, id: string): ChatRecord {
  return findChatInRegistry(root, id, chatParallelListBlocker);
}

export function chatEventProfileBlocker(root: string, profile: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(profile)) return null;
  const target = normalizeChatProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeChatProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in chat event detail. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}
