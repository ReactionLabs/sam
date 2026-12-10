import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { channels, type Channel } from "./channels.js";
import { pairingAttemptCode, redeemPairingCode } from "./pairing.js";
import { resolveBindingProfile } from "./bindings.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";
import type { MessageSource } from "./message-provenance.js";

// Telegram bridge: long-polls the bot API (no public webhook needed, so it works
// from a NAT/tailnet box), maps each allowed Telegram chat to a SAM chat bound to
// the channel's profile, and relays messages both ways. Anyone not on the owner
// list is ignored silently; their id is recorded as a pairing candidate for
// visibility, and a pairing code (pairing.ts, Phase A item 3) is the door in:
// send the code, join the owner list, no hand-copied numeric ids.
export interface SamClient {
 ensureChat(title:string,profile:string):Promise<string>;
 postMessage(chatId:string,content:string):Promise<string>;
}
export interface TelegramUpdate { update_id:number; message?:{ message_id?:number; chat:{id:number}; from?:{id:number; username?:string; first_name?:string}; text?:string } }
export interface BridgeState { offset:number; chats:Record<string,string>; pairingCandidate?:{id:number; username?:string; first_name?:string; at:string} }
function statePath(root:string){return join(resolve(root),".sam","telegram-state.json");}
function stateDbFile(root:string){return join(resolve(root),".sam","telegram-state.db");}
// State convergence (UNIFICATION item 4, twenty-third store): the
// bridge state is SQLite (.sam/telegram-state.db, the skill-curator
// singleton pattern), ONE row holding the state's full JSON so the
// singleton keeps its exact shape. The old telegram-state.json was
// rewritten whole by saveBridgeState after EVERY update the bridge
// handled, and loadBridgeState THREW on a malformed or non-object
// file: a torn write (crash mid-writeFileSync, which is not atomic)
// left the bridge dead at its first line on the next start - the
// runTelegramBridge load is uncaught - with the poll offset, the
// telegram-chat -> SAM-chat map, and any pairing candidate all in
// the one torn file, while readers in other processes (channelForChat
// on the action gate and the loop revisit, deliverToChannel in the
// heartbeat tick, the latter UNGUARDED) caught or propagated the
// same throw off a half-written read. Here each save is a
// single-row UPSERT and connections carry a busy_timeout (the F1
// cross-process lock seam), so no reader in any process can ever
// see a torn state. The migrated loader is forgiving where the old
// one threw (the pairing precedent): a malformed or non-object
// payload reads as the empty bridge state - a torn state's facts
// were already lost when the write tore; dying forever on it only
// adds an outage. First open imports a legacy telegram-state.json
// and renames it telegram-state.json.migrated - imported, never
// deleted; a malformed file or a non-object payload imports
// nothing and is left in place. A pure read on an install with
// neither file creates nothing (the old default-state read,
// preserved). The P9 backup snapshots every .sam/*.db generically,
// so the migrated store is carried with no backup change.
function openBridgeStore(root:string):Database.Database{
 const dir=join(resolve(root),".sam");
 mkdirSync(dir,{recursive:true,mode:0o700});
 if(lstatSync(dir).isSymbolicLink())throw new Error("Unsafe SAM state directory");
 const db=openDatabase(stateDbFile(root));
 db.exec("CREATE TABLE IF NOT EXISTS telegram_state (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)");
 migrateLegacyBridgeState(db,root);
 return db;
}
function migrateLegacyBridgeState(db:Database.Database,root:string):void{
 const row=db.prepare("SELECT data FROM telegram_state WHERE id = 1").get() as {data:string}|undefined;
 if(row)return;
 const file=statePath(root);
 if(!existsSync(file))return;
 let data:unknown;
 try{data=JSON.parse(readFileSync(file,"utf8"));}catch{return;}
 if(!data||typeof data!=="object"||Array.isArray(data))return;
 db.prepare("INSERT OR IGNORE INTO telegram_state (id, data) VALUES (1, ?)").run(JSON.stringify(data));
 renameSync(file,file+".migrated");
}
function rowToBridgeState(data:string):BridgeState|null{
 try{
  const value:unknown=JSON.parse(data);
  if(!value||typeof value!=="object"||Array.isArray(value))return null;
  const raw=value as {offset?:unknown;chats?:unknown;pairingCandidate?:unknown};
  const chats:Record<string,string>={};
  if(raw.chats&&typeof raw.chats==="object"&&!Array.isArray(raw.chats)){
   for(const [key,chatId] of Object.entries(raw.chats as Record<string,unknown>))if(typeof chatId==="string")chats[key]=chatId;
  }
  const state:BridgeState={offset:typeof raw.offset==="number"&&Number.isFinite(raw.offset)?raw.offset:0,chats};
  if(raw.pairingCandidate&&typeof raw.pairingCandidate==="object"&&!Array.isArray(raw.pairingCandidate)){
   const candidate=raw.pairingCandidate as {id?:unknown;username?:unknown;first_name?:unknown;at?:unknown};
   if(typeof candidate.id==="number"){
    const kept:BridgeState["pairingCandidate"]={id:candidate.id,at:typeof candidate.at==="string"?candidate.at:""};
    if(typeof candidate.username==="string")kept.username=candidate.username;
    if(typeof candidate.first_name==="string")kept.first_name=candidate.first_name;
    state.pairingCandidate=kept;
   }
  }
  return state;
 }catch{return null;}
}
function bridgeStoreExists(root:string):boolean{
 return existsSync(stateDbFile(root))||existsSync(statePath(root));
}
// Telegram state store failure visibility (hourly run
// 2026-11-15 14:04 EST): this store is the bridge's one row -
// the poll offset, the telegram-chat -> SAM-chat map, and the
// pairing candidate - and every touch was unguarded.
// loadBridgeState rides runTelegramBridge's first load
// (uncaught: a dead store kills the bridge at its first line
// on start), the heartbeat tick's deliverToChannel
// (unguarded), and channelForChat, which folds every failure
// to null by design - so a dead store silently stripped a
// heartbeat proposal's inherited delivery channel and every
// loop's channel leg, dressed as a chat that lives on no
// channel. Now the store owns its touches (the code-store
// precedent, helpers here because this module already imports
// the ledger and is its own leaf for this seam): a failed
// open/read/write ledgers ONE telegram-state-failed line
// (phase read for the read door, phase write for the write
// door; actor sam; the verbatim reason collapsed and capped;
// never any state content - chat ids and the pairing
// candidate's identity are the owner's data) and rethrows
// exactly, tagged so a catching caller records nothing more
// for the same touch. channelForChat still folds to null
// exactly as before, now countable. An absent store still
// reads as the empty bridge state with no line and creates
// nothing, and a torn row payload still parses forgiving to
// the empty state - only the store touch is guarded.
export type TelegramStateStorePhase = "read" | "write";

export function telegramStateStoreFailureSummary(phase: TelegramStateStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Telegram state store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a telegram-state-failed line carries (census sprint
 * 2026-11-17): recordTelegramStateStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function telegramStateStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordTelegramStateStoreFailure(root: string, phase: TelegramStateStorePhase, error: unknown): void {
  const reason = telegramStateStoreFailureReason(error);
  recordActivity(root, "sam", "telegram-state-failed", telegramStateStoreFailureSummary(phase, reason));
}

function tagTelegramStateStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { telegramStateStoreLedgered?: boolean }).telegramStateStoreLedgered = true;
  }
}

export function isTelegramStateStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { telegramStateStoreLedgered?: boolean }).telegramStateStoreLedgered === true;
}

function failTelegramStateStore(root: string, phase: TelegramStateStorePhase, error: unknown): never {
  if (!isTelegramStateStoreLedgered(error)) recordTelegramStateStoreFailure(root, phase, error);
  tagTelegramStateStoreLedgered(error);
  throw error;
}

// The store's read door: the full bridge state through the store's
// own shape, or the empty state when none has ever been persisted -
// and a read on an install with no store at all creates nothing.
export function loadBridgeState(root:string):BridgeState{
 if(!bridgeStoreExists(root))return {offset:0,chats:{}};
 let db:Database.Database;
 try{db=openBridgeStore(root);}catch(error){failTelegramStateStore(root,"read",error);}
 try{
  const row=db!.prepare("SELECT data FROM telegram_state WHERE id = 1").get() as {data:string}|undefined;
  return row?(rowToBridgeState(row.data)??{offset:0,chats:{}}):{offset:0,chats:{}};
 }catch(error){failTelegramStateStore(root,"read",error);}
 finally{db!.close();}
}
export function saveBridgeState(root:string,state:BridgeState){
 let db:Database.Database;
 try{db=openBridgeStore(root);}catch(error){failTelegramStateStore(root,"write",error);}
 try{
  db!.prepare("INSERT INTO telegram_state (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data").run(JSON.stringify(state));
 }catch(error){failTelegramStateStore(root,"write",error);}
 finally{db!.close();}
}
// The channel a SAM chat lives on, if any: a chat id found in the
// Telegram bridge state belongs to that bridge's telegram channel.
// This is the one resolver for "which channel is this conversation
// on" - the loop-revisit engine's channel leg rides it, and the
// action gate rides it to inherit a heartbeat proposal's delivery
// channel from the chat the proposal was made in. Discord and
// webhook chats carry no chat binding, so they return null.
export function channelForChat(root:string,chatId:string):string|null{
 try{
  const state=loadBridgeState(root);
  if(!Object.values(state.chats).includes(chatId))return null;
 }catch{return null;}
 const telegram=channels(root).find(c=>c.kind==="telegram"&&c.enabled);
 return telegram?telegram.id:null;
}
export function chunkText(text:string,limit=4000):string[]{
 const out:string[]=[];let rest=text;
 while(rest.length>limit){let cut=rest.lastIndexOf("\n",limit);if(cut<limit/2)cut=limit;out.push(rest.slice(0,cut));rest=rest.slice(cut).replace(/^\n/,"");}
 if(rest)out.push(rest);
 return out.length?out:[""];
}
export async function handleTelegramUpdate(deps:{channel:Channel;sam:SamClient;send:(chatId:number,text:string)=>Promise<void>;state:BridgeState;root?:string;presence?:TelegramPresence},update:TelegramUpdate):Promise<void>{
 const msg=update.message;
 deps.state.offset=Math.max(deps.state.offset,update.update_id+1);
 if(!msg||typeof msg.text!=="string"||!msg.text.trim())return;
 const fromId=msg.from?.id;
 if(!fromId||!deps.channel.ownerIds.includes(fromId)){
  deps.state.pairingCandidate={id:fromId??0,username:msg.from?.username,first_name:msg.from?.first_name,at:new Date().toISOString()};
  // Pairing (Phase A item 3): a non-owner whose message is a pairing code
  // (or "pair <code>") redeems it and joins the owner list. Owners are
  // checked FIRST, above, so an owner's code-shaped chat message is never
  // consumed as a code. A failed attempt gets silence, never an oracle -
  // the attempt is counted toward the channel lockout inside redeem.
  if(fromId&&deps.root){
   const attempt=pairingAttemptCode(msg.text);
   if(attempt){
    try{
     const result=redeemPairingCode(deps.root,deps.channel.id,attempt,fromId);
     if(result.ok){
      deps.channel.ownerIds=result.channel.ownerIds;
      await deps.send(msg.chat.id,"Paired - you are on the owner list for this SAM channel now. Send any message to start talking.");
     }
    }catch{/* a pairing error never kills the bridge and never talks to strangers */}
   }
  }
  return;
 }
 // Presence (2026-12-10, Dip's request): on the owner's own
 // 1:1 line, the message is acknowledged the moment it is
 // accepted - a reaction on the message itself ("got it"),
 // then the typing indicator for as long as the turn runs,
 // cleared the moment the reply has gone out (or the turn
 // ends any other way). The scope is structural, not a list:
 // presence fires only where the chat IS the sender (a
 // private chat's id is the person's own id), so group
 // contexts never get it and a stranger never reaches this
 // line at all. Presence is cosmetic and fail-soft by
 // construction (createTelegramPresence never throws): a
 // dead reaction or typing call ledgers its own line and
 // the turn proceeds exactly as before.
 const presence=deps.presence;
 const privateChat=msg.chat.id===fromId;
 if(presence&&privateChat&&Number.isSafeInteger(msg.message_id)){
  await presence.react(msg.chat.id,msg.message_id as number);
 }
 const stopTyping=presence&&privateChat?presence.startTyping(msg.chat.id):undefined;
 try{
 // Deterministic bindings (Phase C item 3): the sender's id is the peer;
 // a peer binding beats a channel-wide binding beats the channel's own
 // profile. No root (older test harnesses) means the channel profile,
 // exactly as before. A routed profile gets its own chat key so two
 // profiles sharing one telegram chat never share a SAM chat.
 const profile=deps.root?resolveBindingProfile(deps.root,deps.channel,fromId).profile:deps.channel.profile;
 const key=profile===deps.channel.profile?String(msg.chat.id):String(msg.chat.id)+":"+profile;
 let chatId=deps.state.chats[key];
 if(!chatId){
  chatId=await deps.sam.ensureChat("Telegram · "+profile,profile);
  deps.state.chats[key]=chatId;
 }
 const reply=await deps.sam.postMessage(chatId,msg.text.trim());
 // Silence is a reply shape, not an error: an empty reply (the
 // rate-limit grace episode already spoke for this cap) sends
 // nothing at all - never an empty Telegram message.
 if(!reply.trim())return;
 for(const part of chunkText(reply))await deps.send(msg.chat.id,part);
 }finally{
  stopTyping?.();
 }
}
/** One getUpdates entry graded on the fields the bridge keys
 *  on (see getUpdates): a plain object whose update_id is a
 *  non-negative safe integer, and whose message, when present
 *  and non-null, is a plain object with a plain-object chat
 *  carrying a safe-integer id, a plain-object from (when
 *  present and non-null) whose id / username / first_name are
 *  graded when present and non-null, a safe-integer
 *  message_id when present and non-null (the presence
 *  reaction keys on it), and a string text when present and
 *  non-null. Fields the bridge never keys on are ungraded by
 *  design. */
function validTelegramUpdate(u:Record<string,unknown>):boolean{
 const plain=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
 if(!Number.isSafeInteger(u.update_id)||(u.update_id as number)<0)return false;
 const msg=u.message;
 if(msg===undefined||msg===null)return true;
 if(!plain(msg))return false;
 if(!plain(msg.chat)||!Number.isSafeInteger(msg.chat.id))return false;
 if(msg.message_id!==undefined&&msg.message_id!==null&&!Number.isSafeInteger(msg.message_id))return false;
 const from=msg.from;
 if(from!==undefined&&from!==null){
  if(!plain(from))return false;
  if(from.id!==undefined&&from.id!==null&&!Number.isSafeInteger(from.id))return false;
  if(from.username!==undefined&&from.username!==null&&typeof from.username!=="string")return false;
  if(from.first_name!==undefined&&from.first_name!==null&&typeof from.first_name!=="string")return false;
 }
 if(msg.text!==undefined&&msg.text!==null&&typeof msg.text!=="string")return false;
 return true;
}
export class TelegramApi {
 constructor(private token:string,private fetchFn:typeof fetch=fetch){}
 private async call(method:string,params:Record<string,unknown>):Promise<unknown>{
  const response=await this.fetchFn("https://api.telegram.org/bot"+this.token+"/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(params)});
  if(!response.ok)throw Error("Telegram request failed (HTTP "+response.status+")");
  // Grade what the parse hands back (hourly run 2026-12-03 11:04 EST):
  // response.json() threw a raw SyntaxError echoing the body bytes on a
  // non-JSON body, and an ok:true body with no result resolved as a
  // successful call - an undelivered sendMessage read as sent. A genuine
  // ok:false payload keeps the standing "Telegram API error".
  let data:unknown;
  try{data=await response.json();}catch{throw Error("Telegram returned a response that was not valid JSON");}
  if(!data||typeof data!=="object"||Array.isArray(data))throw Error("Telegram returned an invalid response");
  // The ok flag itself is graded too (hourly run 2026-12-04
  // 06:04 EST): the 11:04 grading stopped at result presence
  // and the verdict below read ok by truthiness alone, so an
  // ok carried as the string "false" resolved getUpdates as
  // an honest empty poll and sendMessage as a delivered send,
  // and a numeric or object ok resolved both doors as
  // success - a payload Telegram never boolean-marked read
  // as its success verdict. A present, non-null ok must be
  // a boolean under the standing named error (no payload
  // bytes), checked before the API-error line so a boolean
  // false keeps that line; absent or null ok keep their
  // standing read (falsy, the API error below).
  const okValue=(data as {ok?:unknown}).ok;
  if(okValue!==undefined&&okValue!==null&&typeof okValue!=="boolean")throw Error("Telegram returned an invalid response");
  if(!okValue)throw Error("Telegram API error");
  if(!("result" in data))throw Error("Telegram returned an invalid response");
  return (data as {result:unknown}).result;
 }
 async getUpdates(offset:number,timeoutSec:number):Promise<TelegramUpdate[]>{
  const result=await this.call("getUpdates",{offset,timeout:timeoutSec,allowed_updates:["message"]});
  // A non-array result is a failed poll, never an honest empty one.
  if(!Array.isArray(result)||result.some(u=>!u||typeof u!=="object"||Array.isArray(u)))throw Error("Telegram returned an invalid response");
  // Grade the entry fields the bridge keys on (hourly run
  // 2026-12-04 01:04 EST): the envelope grading above stopped
  // at plain-object entries, while handleTelegramUpdate and
  // the poll loop key verdicts on the fields inside - the
  // offset advances by update_id + 1 (a string "7" advanced
  // it to "71" by concatenation, a missing one poisoned it
  // to NaN, a fractional one set 8.9), the owner check
  // compares from.id against the numeric ownerIds (a string
  // "111" read the owner as a stranger), and the chat map
  // and every reply key on chat.id (a string id keyed both).
  // Every field the bridge keys on is graded here under the
  // standing named error, no payload bytes: update_id a
  // non-negative safe integer; a present message a plain
  // object whose chat is a plain object with a safe-integer
  // id (negative allowed - group chats); a present from a
  // plain object whose id, when present, is a safe integer
  // and whose username / first_name, when present, are
  // strings; a present message_id a safe integer (the
  // presence reaction keys on it, 2026-12-10); a present
  // text a string. Absent message / from
  // / from.id / text keep their standing reads (a
  // message-less update only advances the offset; an absent
  // sender is the standing stranger / pairing shape). A
  // misshapen poll dies named and the poll loop ledgers it
  // as a bridge poll failure with backoff, instead of
  // folding the bad fields into the bridge state.
  if(result.some(u=>!validTelegramUpdate(u)))throw Error("Telegram returned an invalid response");
  return result as TelegramUpdate[];
 }
 async sendMessage(chatId:number,text:string):Promise<void>{
  const result=await this.call("sendMessage",{chat_id:chatId,text});
  if(!result||typeof result!=="object"||Array.isArray(result))throw Error("Telegram returned an invalid response");
 }
 // Presence calls (2026-12-10, Dip's request): the reaction
 // that acknowledges a message on receipt and the typing
 // action shown while a turn runs. Both are cosmetic
 // outbound calls on the same bot token; Telegram answers a
 // plain boolean true to each, graded exactly like the
 // webhook registration above - anything else is the
 // standing invalid-response error. Telegram accepts a
 // reaction only from its fixed emoji set (the ack the
 // bridge sends, TELEGRAM_ACK_REACTION, is in it) and only
 // where the bot may react; a refusal here (an old message,
 // a chat the bot cannot react in) is a presence failure,
 // ledgered by the presence seam and never a turn failure.
 async setMessageReaction(chatId:number,messageId:number,emoji:string):Promise<void>{
  const result=await this.call("setMessageReaction",{chat_id:chatId,message_id:messageId,reaction:[{type:"emoji",emoji}]});
  if(result!==true)throw Error("Telegram returned an invalid response");
 }
 async sendChatAction(chatId:number,action:string):Promise<void>{
  const result=await this.call("sendChatAction",{chat_id:chatId,action});
  if(result!==true)throw Error("Telegram returned an invalid response");
 }
 // Webhook registration (2026-12-10, selfwork-6801702d): the
 // push delivery shape. setWebhook makes Telegram POST each
 // update to the bridge's own HTTPS endpoint and disables
 // getUpdates polling for the bot while it is set - the two
 // shapes are mutually exclusive at Telegram, so a bridge in
 // webhook mode must never poll (a getUpdates call against a
 // webhook-configured bot fails with HTTP 409). Telegram
 // answers a plain boolean true; anything else is the standing
 // invalid-response error, never a registered webhook read
 // off a misshapen payload.
 async setWebhook(url:string,secretToken:string):Promise<void>{
  const result=await this.call("setWebhook",{url,secret_token:secretToken,allowed_updates:["message"]});
  if(result!==true)throw Error("Telegram returned an invalid response");
 }
 async deleteWebhook():Promise<void>{
  const result=await this.call("deleteWebhook",{});
  if(result!==true)throw Error("Telegram returned an invalid response");
 }
 async getWebhookInfo():Promise<{url?:unknown;pending_update_count?:unknown}>{
  const result=await this.call("getWebhookInfo",{});
  if(!result||typeof result!=="object"||Array.isArray(result))throw Error("Telegram returned an invalid response");
  return result as {url?:unknown;pending_update_count?:unknown};
 }
}
// SAM dashboard client for the bridge. The dashboard token rotates on every
// dashboard restart, so the bridge discovers it through a provider: an explicit
// token when given, otherwise the latest dashboard URL found in the log file of
// the dashboard running on this same host. Same machine, same owner, files are
// owner-only; a stable service credential is the future replacement for this seam.
export class DashboardSamClient implements SamClient {
 constructor(private baseUrl:string,private token:()=>string,private fetchFn:typeof fetch=fetch,private source:MessageSource="api"){}
 private async api(path:string,init?:RequestInit):Promise<Record<string,unknown>>{
  const response=await this.fetchFn(this.baseUrl+"/api/"+this.token()+path,{...init,headers:{"Content-Type":"application/json","X-SAM-Request":"dashboard",...(init?.headers??{})}});
  if(!response.ok)throw Error("SAM dashboard request failed (HTTP "+response.status+")");
  // Grade what the parse hands back (hourly run 2026-12-03 11:04 EST):
  // a non-JSON body threw a raw SyntaxError echoing the body, a JSON
  // null body threw a raw TypeError in the callers, and a JSON array
  // body resolved in postMessage as "No response." - a misshapen
  // payload read as a SAM that said nothing.
  let data:unknown;
  try{data=await response.json();}catch{throw Error("SAM dashboard returned a response that was not valid JSON");}
  if(!data||typeof data!=="object"||Array.isArray(data))throw Error("SAM dashboard returned an invalid response");
  return data as Record<string,unknown>;
 }
 async ensureChat(title:string,profile:string):Promise<string>{
  // Reuse an existing chat with this title + profile when one exists (e.g. after
  // bridge state loss), instead of piling up duplicate SAM chats.
  // Grade the status payload (hourly run 2026-12-03 13:04 EST): the
  // reuse read rode an Array.isArray guard behind a catch-all, so a
  // non-JSON, null, or array status body, a non-array chats field,
  // and a status with no chats field all folded to an empty list and
  // resolved by creating a duplicate - a misshapen status read as
  // "no existing chat", the pile-up this method exists to prevent -
  // and a matching entry with a missing, numeric, or empty id
  // resolved that phantom value as the chat id. An OK status now
  // grades under this client's standing named errors and no create
  // is attempted for a misshapen shape; the fallthrough to create
  // remains for availability only (the fetch throws, or the status
  // answers not-OK), never for payload shape.
  let status:unknown;let haveStatus=false;let invalidJson=false;
  try{
   const response=await this.fetchFn(this.baseUrl+"/api/status/"+this.token());
   if(response.ok){
    try{status=await response.json();haveStatus=true;}catch{invalidJson=true;}
   }
  }catch{/* fall through to create */}
  if(invalidJson)throw Error("SAM dashboard returned a response that was not valid JSON");
  if(haveStatus){
   if(!status||typeof status!=="object"||Array.isArray(status))throw Error("SAM dashboard returned an invalid response");
   const chats=(status as {chats?:unknown}).chats;
   if(!Array.isArray(chats)||chats.some(c=>!c||typeof c!=="object"||Array.isArray(c)))throw Error("SAM dashboard returned an invalid response");
   // Grade the entry fields the reuse verdict keys on
   // (hourly run 2026-12-04 05:04 EST): the 13:04 grading
   // stopped at entry object-ness and the found entry's
   // id, while the find below compares each entry's
   // title and agent_name against the requested title
   // and profile - a title carried as a number or an
   // object, or an agent_name carried as a number, an
   // object, or a boolean, beside an otherwise matching
   // entry all silently failed the comparison and
   // resolved by creating a duplicate chat, a misshapen
   // status read as "no existing chat", the pile-up
   // this method exists to prevent. Every entry's
   // title, when present and non-null, must now be a
   // string, and every entry's agent_name, when present
   // and non-null, must be a string, else the standing
   // named error with no create attempted. Absent or
   // null fields keep their standing reads (an absent
   // or null title simply cannot match; an absent
   // agent_name reads as the core profile through the
   // ?? null below, exactly as before).
   const entries=chats as Array<{title?:unknown;agent_name?:unknown}>;
   for(const entry of entries){
    if(entry.title!==undefined&&entry.title!==null&&typeof entry.title!=="string")throw Error("SAM dashboard returned an invalid response");
    if(entry.agent_name!==undefined&&entry.agent_name!==null&&typeof entry.agent_name!=="string")throw Error("SAM dashboard returned an invalid response");
   }
   const list=chats as Array<{id?:unknown;title?:unknown;agent_name?:unknown}>;
   const found=list.find(c=>c.title===title&&(c.agent_name??null)===(profile==="sam"?null:profile));
   if(found){
    if(typeof found.id!=="string"||!found.id)throw Error("SAM dashboard returned an invalid response");
    return found.id;
   }
  }
  const created=await this.api("/chats",{method:"POST",body:JSON.stringify({title,agent:profile==="sam"?undefined:profile})}) as {id?:unknown};
  // A create with no usable id is a failed create, never a phantom
  // chat id the bridge then posts into.
  if(typeof created.id!=="string"||!created.id)throw Error("SAM dashboard returned an invalid response");
  return created.id;
 }
 private lastReplyByChat=new Map<string,string>();
 async postMessage(chatId:string,content:string):Promise<string>{
  // Queue parity (Defect 2): the dashboard accepts the message into
  // the chat's queue at any time (the old synchronous door 409'd a
  // message sent while a turn ran, and the bridge lost it). wait:true
  // holds this call until the queue drains and returns the reply in
  // the old shape. Telegram cannot steer a running turn, so this is
  // the floor the brief sets: queue-and-auto-run. A message that
  // folded into a turn whose reply an earlier waiter already claimed
  // returns silence - the answer already went out once.
  const result=await this.api("/chats/"+chatId+"/messages",{method:"POST",body:JSON.stringify({content,source:this.source,wait:true})}) as {reply?:{content?:string;id?:string|null;citation?:{available?:boolean;sourceTitle?:string;sourceChatId?:string;sourceMessageId?:string}|null}};
  // A present reply of the wrong shape (a bare string, an array) is a
  // misshapen payload, not a SAM that said nothing: grading it here
  // keeps it from resolving as the "No response." fallback below. A
  // missing reply keeps that standing fallback.
  if(result.reply!==undefined&&result.reply!==null&&(typeof result.reply!=="object"||Array.isArray(result.reply)))throw Error("SAM dashboard returned an invalid response");
  // Grade the reply fields this door keys on (hourly run
  // 2026-12-04 02:04 EST): the container grading above stopped
  // at the reply's skin, while the bridge trims and chunks the
  // returned text, keys its dedup map on reply.id, and keys the
  // citation line on citation.available / sourceChatId /
  // sourceMessageId / sourceTitle - a content carried as a
  // number or object resolved as that value and would crash
  // the caller's reply.trim() on a raw TypeError, a citation
  // available carried as the string "false" appended the
  // "Found in chat history" line for an unavailable citation,
  // and a numeric sourceTitle was coerced into that line.
  // Every field keyed on is graded here under the standing
  // named error, no payload bytes: content, when present and
  // non-null, a string; id, when present and non-null, a
  // string; citation, when present and non-null, a plain
  // object whose available, when present and non-null, is a
  // boolean and whose sourceTitle / sourceChatId /
  // sourceMessageId, when present and non-null, are strings.
  // Absent or null fields keep their standing reads (absent
  // content reads "No response.", an absent id skips dedup,
  // an absent or unavailable citation appends no line).
  const reply=result.reply as {content?:unknown;id?:unknown;citation?:unknown}|undefined|null;
  if(reply){
   if(reply.content!==undefined&&reply.content!==null&&typeof reply.content!=="string")throw Error("SAM dashboard returned an invalid response");
   if(reply.id!==undefined&&reply.id!==null&&typeof reply.id!=="string")throw Error("SAM dashboard returned an invalid response");
   const cit=reply.citation;
   if(cit!==undefined&&cit!==null){
    if(typeof cit!=="object"||Array.isArray(cit))throw Error("SAM dashboard returned an invalid response");
    const c=cit as {available?:unknown;sourceTitle?:unknown;sourceChatId?:unknown;sourceMessageId?:unknown};
    if(c.available!==undefined&&c.available!==null&&typeof c.available!=="boolean")throw Error("SAM dashboard returned an invalid response");
    if(c.sourceTitle!==undefined&&c.sourceTitle!==null&&typeof c.sourceTitle!=="string")throw Error("SAM dashboard returned an invalid response");
    if(c.sourceChatId!==undefined&&c.sourceChatId!==null&&typeof c.sourceChatId!=="string")throw Error("SAM dashboard returned an invalid response");
    if(c.sourceMessageId!==undefined&&c.sourceMessageId!==null&&typeof c.sourceMessageId!=="string")throw Error("SAM dashboard returned an invalid response");
   }
  }
  const replyId=result.reply?.id??null;
  if(replyId){
   if(this.lastReplyByChat.get(chatId)===replyId)return "";
   this.lastReplyByChat.set(chatId,replyId);
  }
  const text=result.reply?.content??"No response.";
  // Issue #92: a cited reply carries its "Found in chat history"
  // line onto Telegram too - the chat title always, and a deep
  // link to the dashboard when a public base URL is configured
  // (the stable door), so the owner can land on the exact message.
  const citation=result.reply?.citation;
  if(citation?.available&&citation.sourceChatId&&citation.sourceMessageId){
   const base=(process.env.SAM_PUBLIC_URL??"").replace(/\/+$/,"");
   const link=base?base+"#chat="+citation.sourceChatId+"&msg="+citation.sourceMessageId:"";
   return text+"\n\nFound in chat history: "+(citation.sourceTitle||"an earlier chat")+(link?"\n"+link:"");
  }
  return text;
 }
}
export function dashboardTokenFromLog(logPath:string):string{
 const raw=readFileSync(logPath,"utf8");
 const matches=[...raw.matchAll(/dashboard\/([0-9a-f]{32})/g)];
 if(!matches.length)throw Error("Dashboard token not found in log");
 return matches[matches.length-1][1];
}
// Bridge failures are ledgered (hourly run 2026-11-12 22:04 EST):
// the run loop below used to swallow every failure - a thrown
// update handler and a thrown poll both vanished with no line
// anywhere, while the update's offset had already been consumed
// (handleTelegramUpdate advances it first, and the loop saves
// state after the catch), so a lost owner message was lost
// silently and the class was uncountable. The turn-failed seam
// is the precedent: one ledger line per failure, carrying the
// channel, the update id, and the error's own message - never
// the person's message text, never any token. Poll failures
// are once per outage streak (the rate-limit episode
// discipline): a dead token polling every few seconds must not
// flood the ledger, and the next successful poll re-arms it.
// The offset consumption itself does NOT change: redelivering
// an update whose postMessage may already have stored a turn
// would duplicate the owner's message and double-spend a model
// turn, and a poison update retried forever would wedge every
// later update behind it (the heartbeat-isolation lesson). The
// update stays consumed; the line makes the loss countable.
// The reason a bridge failure line carries lives in the
// leaf module error-reason.ts (moved 2026-11-17, hourly run
// 10:04 EST, so the activity ledger - which this module
// imports - can compose through the same seam with no
// import cycle) and is re-exported here so every existing
// import from telegram.js keeps working byte-for-byte.
export { errorReason } from "./error-reason.js";
export function bridgeFailureSummary(channelName:string,updateId:number,error:unknown):string{
 return ("Telegram bridge failed on update "+updateId+" for channel "+channelName+": "+errorReason(error)).slice(0,200);
}
export function bridgePollFailureSummary(channelName:string,error:unknown):string{
 return ("Telegram bridge poll failed for channel "+channelName+": "+errorReason(error)).slice(0,200);
}
export function recordBridgeFailure(root:string,channel:Channel,updateId:number,error:unknown):void{
 recordActivity(root,channel.profile,"bridge-failed",bridgeFailureSummary(channel.name,updateId,error));
}
export function recordBridgePollFailure(root:string,channel:Channel,error:unknown):void{
 recordActivity(root,channel.profile,"bridge-poll-failed",bridgePollFailureSummary(channel.name,error));
}
// Telegram presence (2026-12-10, Dip's request: "like you
// do for me" - Mita reacts to his messages in the Muse app,
// so a message to Sam should visibly land the same way). Two
// signals on the owner's 1:1 line, both carried by
// handleTelegramUpdate so the poll and webhook shapes share
// them: a reaction on the message the moment it is accepted
// (TELEGRAM_ACK_REACTION, a plain thumbs-up from Telegram's
// fixed reaction set - the "got it" mark), and the typing
// indicator for the length of the turn, refreshed on an
// interval safely under Telegram's ~5 second expiry and
// stopped the moment the turn ends, so it can never stick
// after the reply. Presence is fail-soft by contract: this
// factory's methods never throw. A failed reaction ledgers
// ONE telegram-reaction-failed line; a failed typing call
// ledgers ONE telegram-typing-failed line per turn (the
// refresh loop may beat against a dead path for a whole
// turn - the burst coalesces to the first failure, the
// bridge-poll discipline), and either way the turn's own
// outcome is untouched. The lines carry the channel and the
// error's reason - never a message text, never a token.
export const TELEGRAM_ACK_REACTION="👍";
export const TELEGRAM_TYPING_REFRESH_MS=4000;
export interface TelegramPresence {
 react(chatId:number,messageId:number):Promise<void>;
 startTyping(chatId:number):()=>void;
}
export function telegramReactionFailureSummary(channelName:string,error:unknown):string{
 return ("Telegram reaction failed for channel "+channelName+": "+errorReason(error)).slice(0,200);
}
export function telegramTypingFailureSummary(channelName:string,error:unknown):string{
 return ("Telegram typing indicator failed for channel "+channelName+": "+errorReason(error)).slice(0,200);
}
export function recordTelegramReactionFailure(root:string,channel:Channel,error:unknown):void{
 recordActivity(root,channel.profile,"telegram-reaction-failed",telegramReactionFailureSummary(channel.name,error));
}
export function recordTelegramTypingFailure(root:string,channel:Channel,error:unknown):void{
 recordActivity(root,channel.profile,"telegram-typing-failed",telegramTypingFailureSummary(channel.name,error));
}
export function createTelegramPresence(api:TelegramApi,opts:{root:string;channel:Channel;refreshMs?:number}):TelegramPresence{
 const refreshMs=opts.refreshMs??TELEGRAM_TYPING_REFRESH_MS;
 return {
  async react(chatId:number,messageId:number):Promise<void>{
   try{await api.setMessageReaction(chatId,messageId,TELEGRAM_ACK_REACTION);}catch(error){
    try{recordTelegramReactionFailure(opts.root,opts.channel,error);}catch{/* the ledger never breaks the bridge */}
   }
  },
  startTyping(chatId:number):()=>void{
   let stopped=false;
   let ledgered=false;
   const beat=()=>{
    if(stopped)return;
    let attempt:Promise<void>;
    try{attempt=api.sendChatAction(chatId,"typing");}catch(error){attempt=Promise.reject(error);}
    attempt.catch(error=>{
     if(ledgered)return;
     ledgered=true;
     try{recordTelegramTypingFailure(opts.root,opts.channel,error);}catch{/* the ledger never breaks the bridge */}
    });
   };
   beat();
   const timer=setInterval(beat,refreshMs);
   if(typeof timer.unref==="function")timer.unref();
   return ()=>{stopped=true;clearInterval(timer);};
  },
 };
}
// The bridge-poll scorecard (2026-11-18, the measured-proof
// series): the bridge ledgers every poll failure burst as a
// "bridge-poll-failed" line - coalesced, one line per burst,
// the poll re-arming on the next success - and it is the
// largest failure class in the ledger, but no daily surface
// ever counted it, so a degrading network path to Telegram
// was invisible except as scattered ledger lines. This text
// folds the whole ledger's bridge-poll-failed lines to
// counts only: the total (in bursts, the honest unit the
// coalescing writes), and counts per fixed reason bucket
// folded from the summary's own reason text. A reason
// matching no shape is "other" and is never printed. No
// stamp, no channel name, no actor, and no verbatim reason
// enters the text, so a day no poll fails is byte-identical
// and P3-silent, and the first new failed burst is the
// news. A pure read: it creates nothing, spends no model
// call, and retries nothing - the ledger and the bridge are
// untouched, and fixing the network path stays the
// operator's call, not this surface's.
export type BridgePollBucket = "timeout" | "reset" | "http" | "network" | "other";
export function bridgePollBucket(summary:string):BridgePollBucket{
 if(/ETIMEDOUT|connect timeout|timed out|timeout/i.test(summary))return "timeout";
 if(/ECONNRESET|ECONNREFUSED|socket hang up/i.test(summary))return "reset";
 if(/Telegram request failed \(HTTP \d{3}\)/i.test(summary))return "http";
 if(/fetch failed/i.test(summary))return "network";
 return "other";
}
export function bridgePollScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"bridge-poll-failed"});
 const buckets=new Map<BridgePollBucket,number>();
 for(const line of lines){
  const bucket=bridgePollBucket(line.summary);
  buckets.set(bucket,(buckets.get(bucket)??0)+1);
 }
 const byBucket=[...buckets.entries()].sort((a,b)=>a[0].localeCompare(b[0]));
 const out:string[]=[];
 out.push("Bridge poll failures: "+(lines.length>0?"attention":"clear"));
 out.push("Failed poll bursts: "+String(lines.length));
 out.push("By reason: "+(byBucket.length?byBucket.map(([bucket,n])=>bucket+" "+String(n)).join(", "):"none"));
 out.push("Note: counts only, cumulative over the activity ledger, in coalesced bursts (one line per failure burst, not per attempt) - the scorecard never retries a poll or prints a channel name or reason; a new failed burst is the news");
 return out.join("\n");
}
// The bridge failed history scorecard (2026-11-22, the
// measured-proof series): the bridge ledgers every thrown
// update handler as a "bridge-failed" line through the ONE
// writer bridgeFailureSummary above - the update stays
// consumed, so the line is the only trace a lost owner
// message leaves - but the class was never folded, so how
// often an update died in the handler was invisible in
// aggregate (its sibling class, bridge-poll-failed, already
// has its poll scorecard). The parser learns only the fixed
// shape the writer writes: a numeric update id, a non-empty
// channel, and a non-empty reason, consumed and never
// printed; a line from any other kind never parses. The
// fold is counts only: no stamp, no actor, no channel name,
// no update id, and no verbatim reason - distinct channels
// surface as a number only. A pure read: it creates
// nothing, retries no update, and touches no channel.
export function parseBridgeFailedSummary(summary:string):{channel:string}|null{
 const m=/^Telegram bridge failed on update (\d+) for channel ([\s\S]+?): ([\s\S]+)$/.exec(summary);
 if(!m)return null;
 const channel=m[2]??""; const reason=m[3]??"";
 if(!channel.trim()||!reason.trim())return null;
 return {channel};
}
export function bridgeFailedHistoryScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"bridge-failed"});
 let failed=0; let unparseable=0; const channels=new Set<string>();
 for(const line of lines){
  const parsed=parseBridgeFailedSummary(line.summary);
  if(parsed){failed+=1;channels.add(parsed.channel);continue;}
  unparseable+=1;
 }
 const parts:string[]=[];
 parts.push("Bridge failed history: "+(failed>0||unparseable>0?"attention":"clear"));
 parts.push(String(failed)+" failed");
 parts.push(String(channels.size)+" distinct channels");
 parts.push(String(lines.length)+" total");
 if(unparseable>0)parts.push(String(unparseable)+" unparseable");
 return parts.join(", ");
}
// The poll retry backoff (2026-12-02, hourly run 14:04 EST):
// the bridge used to wait a FIXED delay between failed polls,
// forever - during a long Telegram or network outage (the
// ledger's largest failure class: 359 coalesced bursts and
// still accruing) it hammered a dead path every few seconds
// for hours. The delay now doubles per consecutive failed
// poll from the caller's base up to a cap, and the first
// successful poll resets it to the base, so a live path is
// polled at the standing cadence and a dead one is left
// alone for longer and longer stretches. The ledger
// contract is unchanged: still one bridge-poll-failed line
// per burst, still re-armed by the next success - a burst
// just stops being thousands of attempts. Fixing the
// network path itself stays the operator's call.
export const BRIDGE_POLL_MAX_RETRY_DELAY_MS=60000;
export function bridgePollBackoffMs(consecutiveFailures:number,baseMs:number,maxMs:number):number{
 const base=Math.max(0,baseMs);
 const cap=Math.max(base,maxMs);
 if(consecutiveFailures<=1||base===0)return base;
 return Math.min(cap,base*2**(consecutiveFailures-1));
}
export async function runTelegramBridge(opts:{root:string;channel:Channel;sam:SamClient;api:TelegramApi;pollTimeoutSec?:number;pollRetryDelayMs?:number;pollRetryMaxDelayMs?:number;sleep?:(ms:number)=>Promise<void>;stop?:()=>boolean}):Promise<void>{
 const state=loadBridgeState(opts.root);
 const timeout=opts.pollTimeoutSec??30;
 const retryDelayMs=opts.pollRetryDelayMs??3000;
 const retryMaxDelayMs=opts.pollRetryMaxDelayMs??BRIDGE_POLL_MAX_RETRY_DELAY_MS;
 const sleep=opts.sleep??((ms:number)=>new Promise<void>(r=>setTimeout(r,ms)));
 const presence=createTelegramPresence(opts.api,{root:opts.root,channel:opts.channel});
 let pollFailureOpen=false;
 let consecutivePollFailures=0;
 while(!opts.stop?.()){
  let updates:TelegramUpdate[]=[];
  try{updates=await opts.api.getUpdates(state.offset,timeout);pollFailureOpen=false;consecutivePollFailures=0;}catch(error){
   consecutivePollFailures+=1;
   if(!pollFailureOpen){try{recordBridgePollFailure(opts.root,opts.channel,error);}catch{/* the ledger never breaks the bridge */}pollFailureOpen=true;}
   await sleep(bridgePollBackoffMs(consecutivePollFailures,retryDelayMs,retryMaxDelayMs));continue;
  }
  for(const update of updates){
   try{await handleTelegramUpdate({channel:opts.channel,sam:opts.sam,send:(id,text)=>opts.api.sendMessage(id,text),state,root:opts.root,presence},update);}catch(error){/* one bad update never kills the bridge - and it is ledgered, never silent */
    try{recordBridgeFailure(opts.root,opts.channel,update.update_id,error);}catch{/* the ledger never breaks the bridge */}
   }
   saveBridgeState(opts.root,state);
  }
 }
}
// The webhook delivery shape (2026-12-10, selfwork-6801702d,
// Dip's push-on-change doctrine applied to this bridge): the
// long poll above is the ledger's largest failure class (428
// coalesced bridge-poll-failed bursts: ECONNRESET, EPIPE,
// connect timeouts, DNS failures, HTTP 502s - the box's
// outbound path to Telegram resets the poll's long-lived
// fetch often enough that bursts kept accruing for a month,
// and each burst is a window where the owner's messages wait
// unseen). A webhook removes the poll entirely: Telegram
// initiates a short HTTPS POST per update to an endpoint the
// bridge itself serves on loopback, published through the
// box's existing public HTTPS door (Tailscale Funnel). There
// is no long-lived outbound fetch left to reset, so the class
// has no seam to recur on; the poll code and its ledger stay
// exactly as they are for the rollback shape, and the win is
// countable the same way - zero NEW bridge-poll-failed lines
// once this shape is live.
//
// Door discipline, the same as every other SAM door: the
// endpoint is an inbound surface and fails closed. Telegram
// sends the secret token chosen at setWebhook time in the
// X-Telegram-Bot-Api-Secret-Token header of every genuine
// delivery; the intake grades that header against the bridge's
// own secret (timing-safe compare) BEFORE the body is parsed
// or any state moves, and a missing, wrong, or multi-valued
// header is a 401 with nothing accepted, nothing processed,
// nothing ledgered into the chat path. The secret lives only
// in the box env (SAM_TELEGRAM_WEBHOOK_SECRET), never in the
// repo, never in a log line. A correctly headed body must
// still grade as exactly one valid update under the same
// validTelegramUpdate the poll door grades with, else 400.
// Accepted updates answer 200 immediately and process in
// arrival order through one chain, so a long SAM turn never
// holds Telegram's delivery open (a held-open delivery is
// what Telegram retries, and a retry would double the turn);
// processing keeps the poll loop's exact discipline - one bad
// update ledgers a bridge-failed line and never kills the
// bridge, and the state saves after each update.
export type WebhookIntake =
 | { accepted:true; update:TelegramUpdate }
 | { accepted:false; status:401|400 };
export function webhookSecretAccepted(secretToken:string,secretHeader:string|string[]|undefined):boolean{
 if(typeof secretHeader!=="string"||!secretHeader)return false;
 const given=Buffer.from(secretHeader);const expected=Buffer.from(secretToken);
 return given.length===expected.length&&timingSafeEqual(given,expected);
}
export function webhookIntake(secretToken:string,secretHeader:string|string[]|undefined,bodyText:string):WebhookIntake{
 if(!webhookSecretAccepted(secretToken,secretHeader))return {accepted:false,status:401};
 let parsed:unknown;
 try{parsed=JSON.parse(bodyText);}catch{return {accepted:false,status:400};}
 if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))return {accepted:false,status:400};
 if(!validTelegramUpdate(parsed as Record<string,unknown>))return {accepted:false,status:400};
 return {accepted:true,update:parsed as TelegramUpdate};
}
export interface TelegramWebhookServer { port:number; close:()=>Promise<void>; }
export function startTelegramWebhookServer(opts:{root:string;channel:Channel;sam:SamClient;send:(chatId:number,text:string)=>Promise<void>;secretToken:string;port?:number;host?:string;presence?:TelegramPresence}):Promise<TelegramWebhookServer>{
 const state=loadBridgeState(opts.root);
 let chain:Promise<void>=Promise.resolve();
 const processUpdate=(update:TelegramUpdate):Promise<void>=>{
  chain=chain.then(async()=>{
   try{await handleTelegramUpdate({channel:opts.channel,sam:opts.sam,send:opts.send,state,root:opts.root,presence:opts.presence},update);}catch(error){/* one bad update never kills the bridge - and it is ledgered, never silent */
    try{recordBridgeFailure(opts.root,opts.channel,update.update_id,error);}catch{/* the ledger never breaks the bridge */}
   }
   saveBridgeState(opts.root,state);
  });
  return chain;
 };
 const server:Server=createServer((req,res)=>{
  // The secret header grades before anything else, on every
  // hit of any method: an unauthenticated probe learns only
  // that the door is shut (401), never a method or shape hint.
  if(!webhookSecretAccepted(opts.secretToken,req.headers["x-telegram-bot-api-secret-token"])){res.writeHead(401);res.end();req.resume();return;}
  const chunks:Buffer[]=[];let size=0;let refused=false;
  req.on("data",(chunk:Buffer)=>{
   if(refused)return;
   size+=chunk.length;
   if(size>1024*1024){refused=true;res.writeHead(413);res.end();req.destroy();return;}
   chunks.push(chunk);
  });
  req.on("end",()=>{
   if(refused)return;
   if(req.method!=="POST"){res.writeHead(405);res.end();return;}
   const verdict=webhookIntake(opts.secretToken,req.headers["x-telegram-bot-api-secret-token"],Buffer.concat(chunks).toString("utf8"));
   if(!verdict.accepted){res.writeHead(verdict.status);res.end();return;}
   res.writeHead(200);res.end();
   void processUpdate(verdict.update);
  });
  req.on("error",()=>{/* a dead sender never breaks the bridge */});
 });
 const host=opts.host??"127.0.0.1";
 const port=opts.port??4322;
 return new Promise((resolveServer,reject)=>{
  server.once("error",reject);
  server.listen(port,host,()=>{
   const address=server.address();
   const boundPort=address&&typeof address==="object"?address.port:port;
   resolveServer({port:boundPort,close:()=>new Promise<void>((done)=>{server.close(()=>done());})});
  });
 });
}
// Webhook bridge runner: register the webhook with Telegram
// FIRST (a failed registration starts no listener, so the box
// never serves a door Telegram cannot use), then serve until
// stopped. Stopping the bridge does NOT delete the webhook:
// the delivery shape is a deliberate operator setting, and
// rollback to polling is one deliberate act - deleteWebhook
// plus removing the webhook env - never a side effect of a
// restart, so a crash-restart cycle can never strand the bot
// with a webhook pointing at a polling bridge (the 409 shape)
// or silently flip delivery shapes.
export async function runTelegramWebhookBridge(opts:{root:string;channel:Channel;sam:SamClient;api:TelegramApi;secretToken:string;webhookUrl:string;port?:number;sleep?:(ms:number)=>Promise<void>;stop?:()=>boolean}):Promise<void>{
 await opts.api.setWebhook(opts.webhookUrl,opts.secretToken);
 const presence=createTelegramPresence(opts.api,{root:opts.root,channel:opts.channel});
 const server=await startTelegramWebhookServer({root:opts.root,channel:opts.channel,sam:opts.sam,send:(id,text)=>opts.api.sendMessage(id,text),secretToken:opts.secretToken,port:opts.port,presence});
 const sleep=opts.sleep??((ms:number)=>new Promise<void>(r=>setTimeout(r,ms)));
 try{
  while(!opts.stop?.())await sleep(250);
 }finally{
  await server.close();
 }
}
