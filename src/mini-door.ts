import { randomUUID, randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { minis } from "./minis.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

// The web door: how a person reaches their mini. Each mini can have one door,
// addressed by an unguessable key in the path, the same pattern as the
// dashboard token. The raw key is shown once when issued; only its hash is
// stored. A visitor's browser keeps a session id, and each session maps to
// exactly one chat bound to the mini's profile, so a mini's web conversations
// live in the same scoped world as everything else it owns.
// Doors are rate-limited per session and per mini. Preference capture applies
// to OWNER door turns: a mini exists to learn its person, and the owner door
// is the person talking. A door issued in visitor mode (P12) is a customer
// talking to that person's SAM: those chats are marked visitor, and capture
// never runs on them - visitor words become neither law nor confirmed fact.
// Stranger hardening (P10): keys are 256-bit and EXPIRE 30 days after issue -
// a leaked link is a bounded credential, not a forever one, and rotation is
// the renewal. Records written before expiry existed carry no expires_at;
// their expiry is created_at + the same TTL, so no live door dies early and
// none lives forever either. Door text is screened and abuse is counted by
// door-guard.ts; probing and aggregate rate caps live there.
export const DOOR_KEY_TTL_DAYS=30;
export type DoorMode = "owner" | "visitor";
interface Door { mini:string; keyHash:string; enabled:boolean; created_at:string; expires_at?:string; keyVersion?:number; homeLink?:boolean; mode?:DoorMode }
interface DoorSession { mini:string; session:string; chatId:string; updated_at:string }
interface DoorFile { doors:Door[]; sessions:DoorSession[] }
function doorPath(root:string){return join(resolve(root),".sam","mini-doors.json");}
function doorsDbFile(root:string){return join(resolve(root),".sam","mini-doors.db");}
// State convergence (UNIFICATION item 4, thirteenth store): the web-door
// store is SQLite (.sam/mini-doors.db, the pairing two-collection
// pattern), one row per door keyed by mini holding the door's full JSON
// in rowid order, plus one row per session keyed by mini+session holding
// its full JSON in rowid order. The old mini-doors.json ({doors,
// sessions} in ONE file) was rewritten whole on every issue, disable,
// session creation, session touch (sessionChat saves the whole file
// even when only a session's updated_at moved), and session rotation -
// that is, on essentially every door message the dashboard process
// serves - and its writers are two processes (the dashboard, the door
// server itself, and the CLI issuing / rotating / disabling on
// demand), so two writers holding the same snapshot silently lost the
// second one's change: a CLI disable or key rotation could revert
// under a concurrent door message's session save, resurrecting a
// bearer credential the operator just killed (a door key is a P10
// credential - a reverted rotation is a live leaked link again), and
// a session mapping could vanish and split one person's conversation
// across two chats. Here each mutation is a single-row INSERT,
// UPDATE, or upsert (an issue replaces exactly its one door row -
// delete + insert, so a re-issued door moves to the end exactly as
// the old array filter + append did - a disable updates exactly its
// door row, a session touch updates exactly its session row), and
// connections carry a busy_timeout (the F1 cross-process lock seam)
// so a writer waits out a peer's transaction instead of dying on
// "database is locked". First open imports a legacy mini-doors.json
// (doors in order, sessions in order) and renames it
// mini-doors.json.migrated - imported, never deleted; a malformed
// file imports nothing and is left in place (the migrated shape
// reads it as no doors instead of throwing, the channels/pairing
// precedent - the old reader threw "Invalid mini doors file", and
// doorForKey / listDoors ride the dashboard's door handler and
// /api/status, so one torn write took every door down). A pure read
// on an install with neither file creates nothing. The P9 backup
// snapshots every .sam/*.db generically, so the migrated store is
// carried with no backup change.
const MAX_SESSIONS=1000;
function openDoorsStore(root:string):Database.Database{
  const dir=join(resolve(root),".sam");
  mkdirSync(dir,{recursive:true,mode:0o700});
  if(lstatSync(dir).isSymbolicLink())throw new Error("Unsafe SAM state directory");
  const db=openDatabase(doorsDbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS mini_doors (mini TEXT PRIMARY KEY, data TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS mini_door_sessions (k TEXT PRIMARY KEY, data TEXT NOT NULL)");
  migrateLegacyDoors(db,root);
  return db;
}
function migrateLegacyDoors(db:Database.Database,root:string):void{
  const doors=db.prepare("SELECT COUNT(*) AS n FROM mini_doors").get() as {n:number};
  const sessions=db.prepare("SELECT COUNT(*) AS n FROM mini_door_sessions").get() as {n:number};
  if(doors.n>0||sessions.n>0)return;
  const file=doorPath(root);
  if(!existsSync(file))return;
  let value:unknown;
  try{value=JSON.parse(readFileSync(file,"utf8"));}catch{return;}
  if(!value||typeof value!=="object"||Array.isArray(value))return;
  const legacy=value as DoorFile;
  if(!Array.isArray(legacy.doors)||!Array.isArray(legacy.sessions))return;
  const insertDoor=db.prepare("INSERT OR IGNORE INTO mini_doors (mini, data) VALUES (?, ?)");
  const insertSession=db.prepare("INSERT OR IGNORE INTO mini_door_sessions (k, data) VALUES (?, ?)");
  const importAll=db.transaction((data:DoorFile)=>{
    for(const raw of data.doors){
      if(!raw||typeof raw!=="object")continue;
      const door=raw as Partial<Door>;
      if(typeof door.mini!=="string"||!door.mini)continue;
      insertDoor.run(door.mini,JSON.stringify(door));
    }
    for(const raw of data.sessions){
      if(!raw||typeof raw!=="object")continue;
      const session=raw as Partial<DoorSession>;
      if(typeof session.mini!=="string"||!session.mini||typeof session.session!=="string"||!session.session)continue;
      insertSession.run(sessionKey(session.mini,session.session),JSON.stringify(session));
    }
  });
  importAll(legacy);
  renameSync(file,file+".migrated");
}
function storeExists(root:string):boolean{
  return existsSync(doorsDbFile(root))||existsSync(doorPath(root));
}
function sessionKey(mini:string,session:string):string{return mini+"\0"+session;}
function rowToDoor(data:string):Door|null{
  try{const value:unknown=JSON.parse(data);return value&&typeof value==="object"?value as Door:null;}
  catch{return null;}
}
function rowToSession(data:string):DoorSession|null{
  try{const value:unknown=JSON.parse(data);return value&&typeof value==="object"?value as DoorSession:null;}
  catch{return null;}
}
function readDoors(db:Database.Database):Door[]{
  const rows=db.prepare("SELECT data FROM mini_doors ORDER BY rowid").all() as Array<{data:string}>;
  const items:Door[]=[];
  for(const row of rows){const door=rowToDoor(row.data);if(door)items.push(door);}
  return items;
}
function readSessions(db:Database.Database):DoorSession[]{
  const rows=db.prepare("SELECT data FROM mini_door_sessions ORDER BY rowid").all() as Array<{data:string}>;
  const items:DoorSession[]=[];
  for(const row of rows){const session=rowToSession(row.data);if(session)items.push(session);}
  return items;
}
// Door-store failure visibility (hourly run 2026-11-14):
// every door surface rides this ONE read, and it threw raw
// on a dead .sam/mini-doors.db with no line anywhere. The
// dashboard door handler calls doorForKey outside its
// message try, so a dead store killed a legitimate key
// holder's door outright (a mini's person, or a client on
// a P12 visitor door); doorModeForKey is the owner/visitor
// scoping read, so the same throw killed the message path
// before the visitor capture fence could be consulted; and
// the direct readers (doorEnabled + listDoors in the status
// payload, the CLI `minis doors` P10 audit) threw raw,
// killing the whole /api/status payload on the same touch.
// Now load owns its touch (the bindings / rate-limit
// precedent): a failed open/read ledgers ONE door-failed
// line (phase read for the direct readers, phase resolve
// for the key / mode / home-link / session resolvers and
// rotateSessionChat's read; actor sam; the verbatim reason
// collapsed and capped; NEVER any door key, session id, or
// door record - a door key is a P10 bearer credential) and
// rethrows exactly, tagged so a catching caller records
// nothing more for the same touch. Resolution still fails
// closed exactly as before: a dead store never reads as an
// invalid key (no false probe counts toward the door
// lockout) and never as a valid one. An absent store still
// reads empty / resolves null with no line and creates
// nothing.
export type DoorPhase = "read" | "resolve";

export function doorFailureSummary(phase:DoorPhase,reason:string):string{
  const clean=reason.replace(/\s+/g," ").trim()||"unknown error";
  return ("Door "+phase+" failed: "+clean).slice(0,200);
}

// The reason a door-failed line carries (census sprint
// 2026-11-17): recordDoorFailure took error.message alone,
// discarding error.cause. Now it composes through errorReason
// (the 04:04 bridge seam): causeless errors keep their plain
// message, a non-Error reads through String, bot-token segments
// are redacted, and no record content ever enters the line.
export function doorFailureReason(error:unknown):string{
 return errorReason(error);
}

export function recordDoorFailure(root:string,phase:DoorPhase,error:unknown):void{
  const reason=doorFailureReason(error);
  recordActivity(root,"sam","door-failed",doorFailureSummary(phase,reason));
}

// The door failed history scorecard (2026-11-23, the
// measured-proof series): the door store's touches ledger
// every failure as a "door-failed" line through the ONE
// writer above (doorFailureSummary, fixed shape "Door
// <phase> failed: <reason>", capped 200; phases read /
// resolve, ridden by recordDoorFailure from the load seam,
// actor sam) - and while self-work's classifyDefect labels
// single lines and the door history scorecard folds the
// guard's blocked / lockout kinds, no surface folds this
// kind, so a dead mini-doors.db - the store every web door
// rides, where a failed resolve fails closed and a
// legitimate key holder's door dies outright - could fail
// every touch with nothing counting the class in aggregate.
// Every failure line is by construction a store touch that
// did not complete, so the verdict is attention when any
// failure was ever recorded or any line is unparseable,
// else clear. This parser is strict: only the two phases
// the writer writes parse, and a non-empty reason is
// required and consumed, never printed - a reason can carry
// a store path and never surfaces here, and no door record
// (a door key is a P10 bearer credential) ever enters the
// fold. A line from any other kind never parses. A pure
// read: it creates nothing, updates nothing, and reads no
// door record - the store seams themselves are untouched.
export function parseDoorFailedSummary(summary:string):{phase:DoorPhase}|null{
  const m=/^Door (read|resolve) failed: ([\s\S]+)$/.exec(summary);
  if(!m)return null;
  if(!(m[2]??"").trim())return null;
  return {phase:m[1] as DoorPhase};
}

export function doorFailedHistoryScorecardText(root:string):string{
  const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"door-failed"});
  let failed=0;
  let unparseable=0;
  let read=0;
  let resolveCount=0;
  for(const line of lines){
    const parsed=parseDoorFailedSummary(line.summary);
    if(parsed){
      failed+=1;
      if(parsed.phase==="read")read+=1;
      else resolveCount+=1;
      continue;
    }
    unparseable+=1;
  }
  const parts:string[]=[];
  parts.push("Door failed history: "+(failed>0||unparseable>0?"attention":"clear"));
  parts.push(String(failed)+" failed");
  parts.push(String(read)+" read");
  parts.push(String(resolveCount)+" resolve");
  parts.push(String(lines.length)+" total");
  if(unparseable>0)parts.push(String(unparseable)+" unparseable");
  return parts.join(", ");
}

function tagDoorLedgered(error:unknown):void{
  if(error!==null&&(typeof error==="object"||typeof error==="function")){
    (error as {doorLedgered?:boolean}).doorLedgered=true;
  }
}

export function isDoorLedgered(error:unknown):boolean{
  return error!==null&&(typeof error==="object"||typeof error==="function")
    &&(error as {doorLedgered?:boolean}).doorLedgered===true;
}

function failDoor(root:string,phase:DoorPhase,error:unknown):never{
  if(!isDoorLedgered(error))recordDoorFailure(root,phase,error);
  tagDoorLedgered(error);
  throw error;
}

// Stored enabled shape grading (gap found 2026-12-07, hourly run
// 05:04 EST, proven in that run's research): rowToDoor casts each
// stored row's JSON straight to Door, so enabled rode the fold
// ungraded while enabled IS the door's on/off switch for a P10
// bearer credential, and every consumer reads it by truthiness,
// not by exact boolean (doorLive gates doorForKey, doorModeForKey,
// doorHomeLink, and doorEnabled; listDoors prints it raw into the
// P10 audit; describeDoorState prints it into door-off refusals).
// Beside one clean control, a door stored with enabled "false"
// (the string) still resolved its key through doorForKey and read
// doorEnabled true - a door the operator disabled comes back if
// the stored flag is a truthy misshape; enabled 42 read the same;
// enabled null, absent, and 0 read back raw and read as disabled
// only by falsy accident. The writers grade the shape by
// construction (issueDoorKey writes enabled: true, a real boolean,
// and disableDoor writes enabled: false) - the read fold is the
// one place it rides bare. The central load() fold (the ONE read
// every door surface rides: readDoorStore, listDoors, doorForKey,
// doorModeForKey, doorHomeLink, doorEnabled, doorOffBlocker,
// peekSessionChat, rotateSessionChat) now grades every door it
// returns through assertDoorEnabled (a real boolean passes, true
// and false both standing reads; anything else dies on "Door
// enabled is not a boolean", shape only, never the value - a door
// record never enters an error, a door key is a P10 bearer
// credential), with the grade running after load's store touch
// closes (the channels / connectors enabled precedent: a shape
// failure is not a store failure and ledgers no door-failed line
// of its own), propagating plainly into every caller's standing
// catch. disableDoor grades its own direct rowToDoor read the
// same way, so a write against a misshapen record fails at its
// read instead of patching blind. Per-record isolation is
// impossible by the fold's own logic: load() folds the whole
// registry into key resolution, so a skipped record would
// silently drop (or silently keep) a bearer door. rowToDoor
// keeps its torn-JSON contract (an unparseable row still reads
// as no door; only a parsed record is graded).
export function assertDoorEnabled(door:Door):void{
  if(typeof door.enabled!=="boolean")throw new Error("Door enabled is not a boolean");
}

// Stored mode shape grading (gap found 2026-12-07, hourly run
// 06:04 EST, proven in that run's research): rowToDoor casts
// each stored row's JSON straight to Door, so mode rode the
// fold ungraded while mode IS the P12 owner/visitor scoping
// switch, and its one live consumer reads it strictly, not
// by truthiness or fold: the dashboard tests
// doorModeForKey(...) === "visitor" to decide that a chat
// is a visitor chat, marked visitor, with preference
// capture NEVER run on it - visitor words become neither
// law nor confirmed fact. Beside one clean control, a
// visitor door stored with mode "Visitor", "VISITOR",
// "owners", "visitor " (trailing space), 42, or true read
// back raw through doorModeForKey, failed the strict
// visitor check, and so served as an OWNER door - capture
// would run on a customer's words, the exact breach P12
// exists to prevent; mode null read "owner" through the
// ?? fold in doorModeForKey and listDoors; listDoors
// printed each misshape raw into the P10 audit. The
// writers grade the shape by construction (issueDoorKey
// writes exactly "owner" or "visitor" - never null, never
// absent on a new record) - the read fold is the one
// place it rides bare. One shape is deliberately NOT a
// misshape: an absent mode. Records written before modes
// existed carry none and read as owner doors by design
// (the P12 note at issueDoorKey), so the grade passes
// undefined and that legacy read keeps standing. The
// central load() fold now grades every door it returns
// through assertDoorMode beside assertDoorEnabled
// (undefined, "owner", and "visitor" pass; anything else
// dies on "Door mode is not a valid door mode", shape
// only, never the value - a door record never enters an
// error, a door key is a P10 bearer credential), with the
// grade running after load's store touch closes (the
// enabled precedent: a shape failure is not a store
// failure and ledgers no door-failed line of its own).
// disableDoor grades its own direct rowToDoor read the
// same way, beside its enabled grade, so a write against
// a misshapen record fails at its read instead of
// patching blind. rowToDoor keeps its torn-JSON contract
// (an unparseable row still reads as no door; only a
// parsed record is graded).
export function assertDoorMode(door:Door):void{
  if(door.mode!==undefined&&door.mode!=="owner"&&door.mode!=="visitor")throw new Error("Door mode is not a valid door mode");
}

// Stored keyHash shape grading (gap found 2026-12-07, hourly
// run 07:04 EST, proven in that run's research): rowToDoor
// casts each stored row's JSON straight to Door, so keyHash
// rode the fold ungraded while keyHash IS the P10 bearer
// credential's stored half: the three key resolvers
// (doorForKey, doorModeForKey, doorHomeLink) loop over EVERY
// door the fold returns and run Buffer.from(door.keyHash,
// "hex") plus a length check and timingSafeEqual against the
// presented key's hash. Beside one clean control, a door
// stored with keyHash 42, null, true, {}, or absent made
// doorForKey throw a raw TypeError out of Buffer.from - and
// because the loop touches every live door, ONE misshapen
// record kills key resolution for every door on the install,
// with an engine error that is neither the named door-failed
// ledger shape (the throw happens after load returns, outside
// its failDoor seam) nor a clean invalid-key null. A door
// stored with keyHash "zzzz" (non-hex), "" (empty), or a
// truncated 32-hex string read back raw and silently never
// matched: the real key holder's door reads exactly like a
// wrong key, a dead credential with no named cause anywhere.
// The writers grade the shape by construction (issueDoorKey
// stores hashKey(key), a sha256 hex digest: exactly 64
// lowercase hex chars, and every fixture and the legacy
// import path carry that same writer shape) - the read fold
// is the one place it rides bare. The central load() fold now
// grades every door it returns through assertDoorKeyHash
// beside assertDoorEnabled and assertDoorMode (a string of
// exactly 64 lowercase hex chars passes; anything else dies
// on "Door keyHash is not a valid key hash", shape only,
// never the value - a door record never enters an error, and
// the hash, while not the key itself, is credential material
// that stays out of errors on the same rule), with the grade
// running after load's store touch closes (the enabled /
// mode precedent: a shape failure is not a store failure and
// ledgers no door-failed line of its own). disableDoor
// grades its own direct rowToDoor read the same way, beside
// its enabled and mode grades, so a write against a
// misshapen record fails at its read instead of patching
// blind. rowToDoor keeps its torn-JSON contract (an
// unparseable row still reads as no door; only a parsed
// record is graded).
export function assertDoorKeyHash(door:Door):void{
  if(typeof door.keyHash!=="string"||!/^[0-9a-f]{64}$/.test(door.keyHash))throw new Error("Door keyHash is not a valid key hash");
}

// Stored homeLink shape grading (gap found 2026-12-07, hourly
// run 08:04 EST, proven in that run's research): rowToDoor
// casts each stored row's JSON straight to Door, so homeLink
// rode the fold ungraded while homeLink IS the switch that
// puts a "Main SAM" link in a door page's header
// (miniDoorPage's homeAnchor; operator doors only, by the
// CLI door door's own description), and its consumers read
// it by truthiness, not by exact boolean: doorHomeLink
// returns !!door.homeLink for the resolved key, and
// listDoors prints !!door.homeLink into the P10 audit.
// Beside one clean control, a door issued WITHOUT the home
// link (the default) stored with homeLink "false" (the
// string), "true", 42, 1, {}, or [] read back raw and
// doorHomeLink resolved TRUE for its real key - a door
// whose operator never granted the link serves the Main
// SAM link anyway, and the audit reports it granted;
// homeLink 0 and null read false only by falsy accident.
// The writers grade the shape by construction
// (issueDoorKey writes homeLink: !!opts?.homeLink, a real
// boolean on every new record) - the read fold is the one
// place it rides bare. One shape is deliberately NOT a
// misshape: an absent homeLink. Records written before
// the flag existed carry none and read as no home link by
// design (the !! fold), so the grade passes undefined and
// that legacy read keeps standing (the door mode
// precedent). The central load() fold now grades every
// door it returns through assertDoorHomeLink beside
// assertDoorEnabled, assertDoorMode, and
// assertDoorKeyHash (undefined and a real boolean pass,
// true and false both standing reads; anything else dies
// on "Door homeLink is not a boolean", shape only, never
// the value - a door record never enters an error), with
// the grade running after load's store touch closes (the
// enabled precedent: a shape failure is not a store
// failure and ledgers no door-failed line of its own).
// disableDoor grades its own direct rowToDoor read the
// same way, beside its enabled, mode, and keyHash grades,
// so a write against a misshapen record fails at its
// read instead of patching blind. rowToDoor keeps its
// torn-JSON contract (an unparseable row still reads as
// no door; only a parsed record is graded).
export function assertDoorHomeLink(door:Door):void{
  if(door.homeLink!==undefined&&typeof door.homeLink!=="boolean")throw new Error("Door homeLink is not a boolean");
}

// Stored keyVersion shape grading (gap found 2026-12-07,
// hourly run 09:04 EST, proven in that run's research):
// rowToDoor casts each stored row's JSON straight to Door,
// so keyVersion rode the fold ungraded while keyVersion IS
// the audit's record of which key generation a door
// carries: listDoors (the P10 audit) is its one consumer
// and prints door.keyVersion ?? 1 raw. Beside clean
// controls, a door stored with keyVersion "2" (the
// string), "1", 42, 0, -1, 1.5, true, {}, or [] read back
// raw and the audit printed each verbatim - a version no
// writer ever wrote reported as the record's true
// generation - and the door's key still resolved for
// every misshape; keyVersion null read 1 only by the ??
// fold's accident, a corrupt record silently masquerading
// as a legacy v1 door. The writers grade the shape by
// construction (issueDoorKey writes keyVersion: 2, a real
// integer, on every new record, and no writer in the
// repo's history ever wrote an explicit 1) - the read
// fold is the one place it rides bare. Two shapes are
// deliberately NOT misshapes: an absent keyVersion
// (records written before versions existed, including
// the legacy mini-doors.json import, read as version 1
// by the ?? fold's design, the standing legacy read) and
// a positive integer (1 is the legacy generation the fold
// itself names, 2 is the current writer, and a future
// generation is an integer by construction). The central
// load() fold now grades every door it returns through
// assertDoorKeyVersion beside assertDoorEnabled,
// assertDoorMode, assertDoorKeyHash, and
// assertDoorHomeLink (undefined and a positive integer
// pass; anything else dies on "Door keyVersion is not a
// valid key version", shape only, never the value - a
// door record never enters an error), with the grade
// running after load's store touch closes (the enabled
// precedent: a shape failure is not a store failure and
// ledgers no door-failed line of its own). disableDoor
// grades its own direct rowToDoor read the same way,
// beside its enabled, mode, keyHash, and homeLink
// grades, so a write against a misshapen record fails at
// its read instead of patching blind. rowToDoor keeps
// its torn-JSON contract (an unparseable row still reads
// as no door; only a parsed record is graded). With this
// grade the door store's writer-shaped fields are all
// graded: enabled, mode, keyHash, homeLink, keyVersion.
export function assertDoorKeyVersion(door:Door):void{
  if(door.keyVersion!==undefined&&(!Number.isInteger(door.keyVersion)||(door.keyVersion as number)<1))throw new Error("Door keyVersion is not a valid key version");
}

// Stored session chatId shape grading (gap found
// 2026-12-07, hourly run 10:04 EST, proven in that run's
// research): rowToSession casts each stored row's JSON
// straight to DoorSession, so chatId rode both session
// read seams ungraded while chatId IS the session's
// binding to exactly one chat: peekSessionChat returns
// it to the dashboard history handler (which hands any
// truthy value to ChatStore.messages as a chat id),
// sessionChat returns it to the message handler (which
// hands it to runChatTurn as the chat the person's
// words land in), and rotateSessionChat spreads the
// found record forward into the rotated binding. Beside
// one clean control, a session stored with chatId 42,
// "", null, true, {}, or [] read back raw through
// peekSessionChat and readDoorStore - 42, true, {}, and
// [] are truthy, so the history handler would query a
// phantom chat instead of reading no chat, while "" and
// null read as no chat only by falsy accident - and the
// sessionChat touch on chatId 42 returned 42 and
// rewrote updated_at, preserving the misshape as the
// standing binding. The writers grade the shape by
// construction (sessionChat and rotateSessionChat store
// createChat()'s return, the dashboard's maker being
// ChatStore.create().id, a generated id string) - the
// read seams are the one place it rides bare. The
// central load() fold now grades every session it
// returns through assertDoorSessionChatId (a non-empty
// string that is its own trim passes - the generated-id
// writer shape; anything else dies on "Door session
// chatId is not a valid chat id", shape only, never the
// value - a session's chat binding never enters an
// error), with the grade running after load's store
// touch closes (the door-field grades' precedent: a
// shape failure is not a store failure and ledgers no
// door-failed line of its own). sessionChat grades its
// own direct rowToSession read the same way (the
// disableDoor precedent), so a touch against a
// misshapen record fails at its read instead of
// returning the misshape and preserving it.
// rowToSession keeps its torn-JSON contract (an
// unparseable row still reads as no session; only a
// parsed record is graded).
export function assertDoorSessionChatId(session:DoorSession):void{
  if(typeof session.chatId!=="string"||session.chatId.length<1||session.chatId!==session.chatId.trim())throw new Error("Door session chatId is not a valid chat id");
}

// Stored session updated_at shape grading (gap found
// 2026-12-07, hourly run 11:04 EST, proven in that run's
// research): rowToSession casts each stored row's JSON
// straight to DoorSession, so updated_at rode the
// central load() fold ungraded while updated_at IS the
// session record's freshness stamp: readDoorStore (the
// store's own read door) returns it raw to any consumer
// of the full door snapshot, and every writer stamps it
// by construction (sessionChat's create and touch, and
// rotateSessionChat, all write new Date().toISOString()).
// Beside one clean control, a session stored with
// updated_at 42, "", null, true, {}, [], "not-a-date",
// or absent read back raw through readDoorStore, and
// peekSessionChat still served the session's chat for
// every misshape - a freshness stamp no writer ever
// wrote reported as the record's true last-touch time,
// and any consumer parsing it gets NaN or a coerced
// phantom date (the delivery queuedAt lesson: Date.parse
// coerces a stored number 42 to the year 2042). The
// sessionChat touch overwrites updated_at, so the fold
// is the seam where the misshape stands unrepaired and
// is served. The central load() fold now grades every
// session it returns through assertDoorSessionUpdatedAt
// beside assertDoorSessionChatId (a string Date.parse
// reads to a finite time passes - the delivery queuedAt
// grade's shape: shape plus parseability, never a value
// ruling, so a parseable string passes even when it is
// not the writers' ISO shape; anything else dies on
// "Door session updated_at is not a valid timestamp",
// shape only, never the value - a session's stamp never
// enters an error), with the grade running after load's
// store touch closes (the door-field grades' precedent:
// a shape failure is not a store failure and ledgers no
// door-failed line of its own). sessionChat grades its
// own direct rowToSession read the same way (the
// chatId precedent), so a touch against a misshapen
// record fails at its read instead of silently
// overwriting the evidence. rowToSession keeps its
// torn-JSON contract (an unparseable row still reads
// as no session; only a parsed record is graded).
export function assertDoorSessionUpdatedAt(session:DoorSession):void{
  if(typeof session.updated_at!=="string"||!Number.isFinite(Date.parse(session.updated_at)))throw new Error("Door session updated_at is not a valid timestamp");
}

// Stored session mini shape grading (gap found
// 2026-12-07, hourly run 12:04 EST, proven in that run's
// research): rowToSession casts each stored row's JSON
// straight to DoorSession, so mini rode the central
// load() fold ungraded while mini IS the session
// record's owner binding: peekSessionChat and
// rotateSessionChat find a session by matching s.mini
// against the door's mini name, listDoors counts a
// door's sessions by the same match, and readDoorStore
// returns the record raw to any consumer of the full
// door snapshot. Beside one clean control, a session
// stored with mini 42, "", " sam", null, true, {}, [],
// or absent read back raw through readDoorStore,
// peekSessionChat returned null for every misshape (the
// session silently orphaned - its person's next door
// visit mints a NEW chat and loses the standing binding,
// with no error anywhere), listDoors counted 0 sessions
// for the sam door, and the sessionChat touch still
// returned the chat and rewrote updated_at with the
// misshapen mini preserved (its row lookup rides the
// storage key, never the record's own mini field, so
// the one seam that touches the record never consults
// it). (A stored mini of "SAM" also orphaned the
// session in the proof, but it is a well-shaped name
// for a different door, a value mismatch, not a shape
// misshape: this grade polices shape only, never
// registry membership, so it still reads, by design.)
// The writers grade the shape by construction
// (sessionChat and rotateSessionChat store the miniName
// they were handed, which in production is a door's own
// mini resolved through doorForKey - a name
// miniDoorBlocker validated at issue) - the read seams
// are the one place it rides bare. The central load()
// fold now grades every session it returns through
// assertDoorSessionMini beside assertDoorSessionChatId
// and assertDoorSessionUpdatedAt (a non-empty string
// that is its own trim passes - the chatId grade's
// shape, the issued-name writer shape; anything else
// dies on "Door session mini is not a valid mini name",
// shape only, never a value ruling - the grade polices
// the shape, never membership in the door registry, so
// a session whose door was later removed still reads),
// with the grade running after load's store touch
// closes (the door-field grades' precedent: a shape
// failure is not a store failure and ledgers no
// door-failed line of its own). sessionChat grades its
// own direct rowToSession read the same way (the
// chatId / updated_at precedent), so a touch against a
// misshapen record fails at its read instead of
// returning the chat and preserving the misshape.
// rowToSession keeps its torn-JSON contract (an
// unparseable row still reads as no session; only a
// parsed record is graded).
export function assertDoorSessionMini(session:DoorSession):void{
  if(typeof session.mini!=="string"||session.mini.length<1||session.mini!==session.mini.trim())throw new Error("Door session mini is not a valid mini name");
}

// Stored session session shape grading (gap found
// 2026-12-07, hourly run 13:04 EST, proven in that run's
// research): rowToSession casts each stored row's JSON
// straight to DoorSession, so session rode the central
// load() fold ungraded while session IS the session
// record's own lookup token: peekSessionChat and
// rotateSessionChat find a session by matching s.session
// against the caller's token, sessionChat's row lookup
// rides the storage key (mini + session) and never
// consults the record's own session field, and
// readDoorStore returns the record raw to any consumer
// of the full door snapshot. Beside one clean control, a
// session stored with session 42, "", " sam", "short",
// null, true, {}, [], or absent read back raw through
// readDoorStore, peekSessionChat returned null for every
// misshape (the session silently orphaned - its person's
// next door visit mints a NEW chat and loses the
// standing binding, with no error anywhere), listDoors
// still counted the session for the sam door, and the
// sessionChat touch still returned the chat and rewrote
// updated_at with the misshapen session preserved. The
// writers grade the shape by construction (the door
// page mints crypto.randomUUID() or the "s"+timestamp+
// hex fallback, and both entry seams enforce exactly
// /^[A-Za-z0-9-]{16,64}$/ on the token - peekSessionChat
// returns null for any other shape and sessionChat
// throws "Invalid session" - so a stored token in any
// other shape can never be matched by any caller, ever:
// it is unreachable by construction, not merely
// unusual). The central load() fold now grades every
// session it returns through assertDoorSessionSession
// beside assertDoorSessionChatId,
// assertDoorSessionUpdatedAt, and assertDoorSessionMini
// (a string matching /^[A-Za-z0-9-]{16,64}$/ passes -
// the entry seams' own token shape, the writer shape;
// anything else dies on "Door session session is not a
// valid session id", shape only, never a value - the
// grade polices the shape, never which session a record
// belongs to, so a well-shaped token for a different
// session still reads), with the grade running after
// load's store touch closes (the door-field grades'
// precedent: a shape failure is not a store failure and
// ledgers no door-failed line of its own). sessionChat
// grades its own direct rowToSession read the same way
// (the chatId / updated_at / mini precedent), so a touch
// against a misshapen record fails at its read instead
// of returning the chat and preserving the misshape.
// rowToSession keeps its torn-JSON contract (an
// unparseable row still reads as no session; only a
// parsed record is graded). With this grade the door
// store's session half is fully graded (chatId,
// updated_at, mini, session) and the door store grading
// series is closed.
export function assertDoorSessionSession(session:DoorSession):void{
  if(typeof session.session!=="string"||!/^[A-Za-z0-9-]{16,64}$/.test(session.session))throw new Error("Door session session is not a valid session id");
}

function load(root:string,phase:DoorPhase="read"):DoorFile{
  if(!storeExists(root))return {doors:[],sessions:[]};
  let db:Database.Database;
  try{db=openDoorsStore(root);}catch(error){failDoor(root,phase,error);}
  let file:DoorFile={doors:[],sessions:[]};
  try{file={doors:readDoors(db!),sessions:readSessions(db!)};}
  catch(error){failDoor(root,phase,error);}
  finally{db!.close();}
  // The enabled, mode, keyHash, homeLink, and keyVersion
  // grades (see assertDoorEnabled / assertDoorMode /
  // assertDoorKeyHash / assertDoorHomeLink /
  // assertDoorKeyVersion) run after the store touch
  // closes: a shape failure is not a store failure and
  // ledgers no door-failed line of its own.
  for(const door of file.doors){assertDoorEnabled(door);assertDoorMode(door);assertDoorKeyHash(door);assertDoorHomeLink(door);assertDoorKeyVersion(door);}
  // The session chatId, updated_at, mini, and session
  // grades (see assertDoorSessionChatId /
  // assertDoorSessionUpdatedAt / assertDoorSessionMini /
  // assertDoorSessionSession) run in the same place,
  // after the store touch closes, for the same reason.
  for(const session of file.sessions){assertDoorSessionChatId(session);assertDoorSessionUpdatedAt(session);assertDoorSessionMini(session);assertDoorSessionSession(session);}
  return file;
}
// The store's read door (the readPairingStore precedent): the full
// door snapshot read through the store's own shape. A pure read on
// an install with neither file creates nothing.
export function readDoorStore(root:string):DoorFile{
  return load(root);
}
function hashKey(key:string):string{return createHash("sha256").update(key).digest("hex");}
export function doorExpiry(door:Door):string{
  if(door.expires_at)return door.expires_at;
  const created=Date.parse(door.created_at);
  return new Date((Number.isFinite(created)?created:0)+DOOR_KEY_TTL_DAYS*86400000).toISOString();
}
function doorLive(door:Door,now=Date.now()):boolean{
  return door.enabled&&now<Date.parse(doorExpiry(door));
}
export interface DoorAudit { mini:string; enabled:boolean; expired:boolean; created_at:string; expires_at:string; keyVersion:number; homeLink:boolean; mode:DoorMode; sessions:number }
export function listDoors(root:string,now=Date.now()):DoorAudit[]{
  const file=load(root);
  return file.doors.map(door=>({mini:door.mini,enabled:door.enabled,expired:now>=Date.parse(doorExpiry(door)),created_at:door.created_at,expires_at:doorExpiry(door),keyVersion:door.keyVersion??1,homeLink:!!door.homeLink,mode:door.mode??"owner",sessions:file.sessions.filter(s=>s.mini===door.mini).length}));
}
function foldDoorName(name:string):string{
  return name.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"");
}
/** The ONE source carrying the mini-door name refusal
 *  (refusal-class sweep, 2026-11-27): issueDoorKey, the ONE
 *  seam every door key issue rides, refused a name that is
 *  not a valid door name with the bare "Mini not found" -
 *  echoing no value, naming none of the valid names, and
 *  offering no fold correction, so a folded name ("Dip",
 *  "Second Shift") dead-ended at the door that ISSUES a
 *  bearer credential. The valid names are a registry: "sam"
 *  (the core itself - the main SAM gets a door too, not just
 *  the minis) plus every registered mini. miniDoorBlocker
 *  carries the refusal (value echoed, door names named as
 *  the registry, fold correction when exactly one name
 *  matches folded for case and separators); the registry is
 *  dynamic per install, so the exactly-one-match rule is
 *  what keeps a correction unambiguous. issueDoorKey throws
 *  it before any key is generated or any door row written.
 *  disableDoor keeps its boolean contract for internal
 *  callers (an unknown name is a no-op false); the CLI
 *  door-off door reads the issued-doors registry through
 *  doorOffBlocker below before it calls it. Null means
 *  the name can be issued a door. */
export function miniDoorBlocker(root:string,value:unknown):string|null{
  const names=["sam",...minis(root).map(m=>m.name)];
  if(typeof value==="string"&&names.includes(value))return null;
  const target=typeof value==="string"?foldDoorName(value):"";
  const matches=target?names.filter(n=>foldDoorName(n)===target):[];
  const fix=matches.length===1?matches[0]!:null;
  return "Unknown mini \""+String(value)+"\". Minis: "+names.join(", ")+(fix?". Did you mean \""+fix+"\"?":"");
}
export function issueDoorKey(root:string,miniName:string,opts?:{homeLink?:boolean;visitor?:boolean}):string{
  const nameBlocker=miniDoorBlocker(root,miniName);
  if(nameBlocker)throw new Error(nameBlocker);
  const key=randomBytes(32).toString("hex");
  const now=new Date();
  // Door mode (P12): an owner door is the mini's own person talking; a
  // visitor door is a customer of theirs. Records written before modes
  // existed read as owner doors, so live doors keep learning their person.
  const door:Door={mini:miniName,keyHash:hashKey(key),enabled:true,homeLink:!!opts?.homeLink,mode:opts?.visitor?"visitor":"owner",created_at:now.toISOString(),expires_at:new Date(now.getTime()+DOOR_KEY_TTL_DAYS*86400000).toISOString(),keyVersion:2};
  const db=openDoorsStore(root);
  try{
    // Replace exactly this mini's door row: delete + insert moves a
    // re-issued door to the end, the old array filter + append order.
    const replace=db.transaction(()=>{
      db.prepare("DELETE FROM mini_doors WHERE mini = ?").run(miniName);
      db.prepare("INSERT INTO mini_doors (mini, data) VALUES (?, ?)").run(miniName,JSON.stringify(door));
    });
    replace();
  }finally{db.close();}
  return key;
}
export function doorModeForKey(root:string,key:string):DoorMode|null{
  if(!keyShapeOk(key))return null;
  const wanted=Buffer.from(hashKey(key),"hex");
  for(const door of load(root,"resolve").doors){
    if(!doorLive(door))continue;
    const stored=Buffer.from(door.keyHash,"hex");
    if(stored.length===wanted.length&&timingSafeEqual(stored,wanted))return door.mode??"owner";
  }
  return null;
}
export function disableDoor(root:string,miniName:string):boolean{
  if(!storeExists(root))return false;
  const db=openDoorsStore(root);
  try{
    const row=db.prepare("SELECT data FROM mini_doors WHERE mini = ?").get(miniName) as {data:string}|undefined;
    const door=row?rowToDoor(row.data):null;
    // The enabled, mode, keyHash, homeLink, and
    // keyVersion grades (see assertDoorEnabled /
    // assertDoorMode / assertDoorKeyHash /
    // assertDoorHomeLink / assertDoorKeyVersion) ride
    // this door's own direct read too: a write against a
    // misshapen record fails at its read instead of
    // patching blind.
    if(door){assertDoorEnabled(door);assertDoorMode(door);assertDoorKeyHash(door);assertDoorHomeLink(door);assertDoorKeyVersion(door);}
    if(!door||!door.enabled)return false;
    door.enabled=false;
    db.prepare("UPDATE mini_doors SET data = ? WHERE mini = ?").run(JSON.stringify(door),miniName);
    return true;
  }finally{db.close();}
}
/** How one issued door is named in a door-off refusal:
 *  its mini name and its enabled state ONLY. A door's
 *  key hash is the bearer secret itself and never
 *  enters a refusal. */
export function describeDoorState(door:Door):string{
  return door.mini+" ("+(door.enabled?"enabled":"disabled")+")";
}
/** The ONE source carrying the door-off refusal
 *  (refusal-class sweep, 2026-11-28): the CLI `minis
 *  door-off <name>` door rode disableDoor alone, so an
 *  unknown name - or a real mini's name typed folded
 *  ("SAM", "Second Shift") - silently returned
 *  {disabled:false} with exit 0, naming nothing, at
 *  the door that CLOSES a bearer-token web door: a
 *  door-off the owner believes landed leaves the door
 *  resolving, and a name with no door issued, and a
 *  door already disabled, all read exactly the same
 *  false. The registry for THIS door is the issued
 *  doors alone - miniDoorBlocker is not its source:
 *  its registry is door NAMES (sam + the minis, door
 *  or no door), and a name with no door issued must
 *  not read as disablable. An exact name carrying an
 *  enabled door reads no blocker; an exact name whose
 *  door is already disabled refuses naming that state;
 *  an exact valid door name with no door issued
 *  refuses naming that; anything else refuses with
 *  the value echoed, the issued doors named as the
 *  registry (name and state only, via
 *  describeDoorState), and a fold correction when
 *  exactly one issued door's name matches folded for
 *  case and separators. Null means the name carries
 *  an enabled door that can be disabled. */
export function doorOffBlocker(root:string,value:unknown):string|null{
  const doors=load(root).doors;
  const registry=doors.length?doors.map(describeDoorState).join(", "):"none issued";
  if(typeof value==="string"){
    const door=doors.find(d=>d.mini===value);
    if(door){
      if(door.enabled)return null;
      return "Door for \""+value+"\" is already disabled. Doors: "+registry;
    }
    const names=["sam",...minis(root).map(m=>m.name)];
    if(names.includes(value))return "No door issued for \""+value+"\" - nothing to disable. Doors: "+registry;
  }
  const target=typeof value==="string"?foldDoorName(value):"";
  const matches=target?doors.filter(d=>foldDoorName(d.mini)===target):[];
  const fix=matches.length===1?matches[0]!.mini:null;
  return "Unknown door \""+String(value)+"\". Doors: "+registry+(fix?". Did you mean \""+fix+"\"?":"");
}
/** Resolve a door-off target: the exact name of an
 *  issued, still-enabled door, or throw doorOffBlocker.
 *  The CLI door-off door resolves through here before
 *  anything is disabled and disables by the resolved
 *  name; disableDoor keeps its boolean contract for
 *  internal callers - the store seam stays permissive
 *  by design. */
export function findDoorToDisable(root:string,value:unknown):string{
  const blocker=doorOffBlocker(root,value);
  if(blocker)throw new Error(blocker);
  return value as string;
}
export function doorEnabled(root:string,miniName:string):boolean{return load(root).doors.some(d=>d.mini===miniName&&doorLive(d));}
function keyShapeOk(key:string):boolean{return /^[0-9a-f]{32}$/.test(key)||/^[0-9a-f]{64}$/.test(key);}
export function doorForKey(root:string,key:string):string|null{
  if(!keyShapeOk(key))return null;
  const wanted=Buffer.from(hashKey(key),"hex");
  for(const door of load(root,"resolve").doors){
    if(!doorLive(door))continue;
    const stored=Buffer.from(door.keyHash,"hex");
    if(stored.length===wanted.length&&timingSafeEqual(stored,wanted))return door.mini;
  }
  return null;
}
export function doorHomeLink(root:string,key:string):boolean{
  if(!keyShapeOk(key))return false;
  const wanted=Buffer.from(hashKey(key),"hex");
  for(const door of load(root,"resolve").doors){
    if(!doorLive(door))continue;
    const stored=Buffer.from(door.keyHash,"hex");
    if(stored.length===wanted.length&&timingSafeEqual(stored,wanted))return !!door.homeLink;
  }
  return false;
}
export function peekSessionChat(root:string,miniName:string,session:string):string|null{
  if(!/^[A-Za-z0-9-]{16,64}$/.test(session))return null;
  return load(root,"resolve").sessions.find(s=>s.mini===miniName&&s.session===session)?.chatId??null;
}
export function sessionChat(root:string,miniName:string,session:string,createChat:()=>string):string{
  if(!/^[A-Za-z0-9-]{16,64}$/.test(session))throw new Error("Invalid session");
  if(storeExists(root)){
    const db=openDoorsStore(root);
    try{
      const row=db.prepare("SELECT data FROM mini_door_sessions WHERE k = ?").get(sessionKey(miniName,session)) as {data:string}|undefined;
      const found=row?rowToSession(row.data):null;
      // The session chatId, updated_at, mini, and
      // session grades (see assertDoorSessionChatId /
      // assertDoorSessionUpdatedAt /
      // assertDoorSessionMini /
      // assertDoorSessionSession) ride this session's
      // own direct read too: a touch against a misshapen
      // record fails at its read instead of returning
      // the misshape and preserving it, or silently
      // overwriting the stamp's evidence.
      if(found){assertDoorSessionChatId(found);assertDoorSessionUpdatedAt(found);assertDoorSessionMini(found);assertDoorSessionSession(found);}
      if(found){
        // The touch: exactly this session's row moves, nothing else.
        found.updated_at=new Date().toISOString();
        db.prepare("UPDATE mini_door_sessions SET data = ? WHERE k = ?").run(JSON.stringify(found),sessionKey(miniName,session));
        return found.chatId;
      }
    }finally{db.close();}
  }
  const chatId=createChat();
  const record:DoorSession={mini:miniName,session,chatId,updated_at:new Date().toISOString()};
  const db=openDoorsStore(root);
  try{
    const insert=db.transaction(()=>{
      db.prepare("INSERT INTO mini_door_sessions (k, data) VALUES (?, ?)").run(sessionKey(miniName,session),JSON.stringify(record));
      // The 1,000-session cap, pruned oldest-first (the old slice(-1000)).
      const {n}=db.prepare("SELECT COUNT(*) AS n FROM mini_door_sessions").get() as {n:number};
      if(n>MAX_SESSIONS)db.prepare("DELETE FROM mini_door_sessions WHERE rowid IN (SELECT rowid FROM mini_door_sessions ORDER BY rowid ASC LIMIT ?)").run(n-MAX_SESSIONS);
    });
    insert();
  }finally{db.close();}
  return chatId;
}
export function rotateSessionChat(root:string,miniName:string,session:string,createChat:()=>string):string{
  const existing=storeExists(root)?load(root,"resolve"):{doors:[],sessions:[]};
  const chatId=createChat();
  const found=existing.sessions.find(s=>s.mini===miniName&&s.session===session);
  const record:DoorSession=found?{...found,chatId,updated_at:new Date().toISOString()}:{mini:miniName,session,chatId,updated_at:new Date().toISOString()};
  const db=openDoorsStore(root);
  try{
    db.prepare("INSERT INTO mini_door_sessions (k, data) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET data = excluded.data").run(sessionKey(miniName,session),JSON.stringify(record));
  }finally{db.close();}
  return chatId;
}
export class RateLimiter {
  private hits=new Map<string,number[]>();
  constructor(private perWindow=30,private windowMs=3600000,private minGapMs=2000){}
  allow(key:string,now=Date.now()):boolean{
    const list=(this.hits.get(key)??[]).filter(t=>now-t<this.windowMs);
    if(list.length>=this.perWindow)return false;
    if(list.length&&now-list[list.length-1]<this.minGapMs)return false;
    list.push(now);this.hits.set(key,list);return true;
  }
}
function esc(text:string):string{return text.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
export function miniDoorPage(person:string,miniName:string,homeLink=false):string{
  const core=miniName==="sam";
  const title=core?"SAM":esc(person)+"'s SAM";
  const hint=core?"Your main SAM. Everything it knows, it knows for you.":("Say hello. This is "+esc(person)+"'s own SAM, it only knows their world.");
  const homeAnchor=homeLink?'<a href="/sam" style="margin-left:auto;color:#80b4ff;text-decoration:none;font-size:14px">Main SAM</a>':"";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${title}</title><style>
*{box-sizing:border-box}body{margin:0;background:#101114;color:#f2f3f5;font:16px/1.5 -apple-system,"Segoe UI",sans-serif;height:100dvh;display:flex;flex-direction:column}
header{padding:14px 18px;border-bottom:1px solid #26282e;display:flex;gap:10px;align-items:center;color:#dbe7ff}header svg{width:22px;height:22px;stroke:#80b4ff;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}header strong{font-size:17px;color:#f2f3f5}
#thread{flex:1;overflow-y:auto;padding:18px 14px;display:flex;flex-direction:column;gap:10px}
.bubble{max-width:88%;padding:10px 13px;border-radius:16px;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text;-webkit-touch-callout:default;position:relative}
.bubble.user{align-self:flex-end;background:#245a9c;border-bottom-right-radius:5px}.bubble.assistant{align-self:flex-start;background:#1d1f24;border:1px solid #2b2e35;border-bottom-left-radius:5px}
.copy{float:right;margin:0 0 6px 10px;min-height:36px;padding:8px 12px;background:#0008;border:0;border-radius:9px;color:#e6e9ee;font-size:13px;cursor:pointer}
#toBottom{position:fixed;right:16px;bottom:96px;width:42px;height:42px;border-radius:50%;background:#282a30;border:1px solid #3a3d44;color:#f2f3f5;display:none;align-items:center;justify-content:center;font-size:18px;cursor:pointer}
form{display:flex;gap:8px;padding:12px 14px calc(12px + env(safe-area-inset-bottom));border-top:1px solid #26282e;background:#15161a}
textarea{flex:1;resize:none;background:#1d1f24;border:1px solid #33363d;border-radius:12px;color:#f2f3f5;padding:11px 12px;font:inherit;max-height:120px}
button.send{background:#2f6fbd;border:0;border-radius:12px;color:#fff;padding:0 18px;font:inherit;cursor:pointer}button.send:disabled{opacity:.5}
.hint{padding:26px 10px;text-align:center;color:#9398a4}
</style></head><body>
<header><svg viewBox="0 0 24 24"><path d="M18 11c-1.5 0-2.5.5-3 2" />
  <path d="M4 6a2 2 0 0 0-2 2v4a5 5 0 0 0 5 5 8 8 0 0 1 5 2 8 8 0 0 1 5-2 5 5 0 0 0 5-5V8a2 2 0 0 0-2-2h-3a8 8 0 0 0-5 2 8 8 0 0 0-5-2z" />
  <path d="M6 11c1.5 0 2.5.5 3 2" /></svg><strong>${title}</strong>${homeAnchor}</header>
<div id="thread"><div class="hint">${hint}</div></div>
<button id="toBottom" title="Jump to latest">&#8595;</button>
<form id="composer"><textarea id="message" rows="1" maxlength="2000" placeholder="Message SAM..."></textarea><button class="send" id="send">Send</button></form>
<script>
const KEY=location.pathname.split("/").pop();
let session=localStorage.getItem("sam-mini-session");
if(!session){session=(crypto.randomUUID?crypto.randomUUID():"s"+Date.now()+Math.random().toString(16).slice(2));localStorage.setItem("sam-mini-session",session);}
const thread=document.getElementById("thread"),input=document.getElementById("message"),send=document.getElementById("send"),toBottom=document.getElementById("toBottom");
fetch("/mini/"+KEY+"/history?session="+encodeURIComponent(session)).then(r=>r.json()).then(d=>{for(const m of (d.messages||[]))bubble(m.role,m.content);}).catch(()=>{});
function fallbackCopyText(text){try{var ta=document.createElement("textarea");ta.value=text;ta.readOnly=true;ta.style.position="fixed";ta.style.top="0";ta.style.left="0";ta.style.opacity="0";ta.style.fontSize="16px";document.body.append(ta);ta.focus();ta.setSelectionRange(0,text.length);var ok=false;try{ok=document.execCommand("copy");}catch(e){ok=false;}ta.remove();return ok;}catch(e){return false;}}
function bubble(role,text){const hint=thread.querySelector(".hint");if(hint)hint.remove();const b=document.createElement("div");b.className="bubble "+role;const c=document.createElement("button");c.className="copy";c.textContent="Copy";c.onclick=async()=>{let ok=fallbackCopyText(text);if(!ok&&navigator.clipboard&&window.isSecureContext){try{await navigator.clipboard.writeText(text);ok=true;}catch(e){ok=false;}}c.textContent=ok?"Copied":"Long-press text to copy";setTimeout(()=>{c.textContent="Copy";},1600);};const sp=document.createElement("span");sp.textContent=text;b.append(c,sp);thread.append(b);thread.scrollTop=thread.scrollHeight;}
thread.addEventListener("scroll",()=>{const d=thread.scrollHeight-thread.scrollTop-thread.clientHeight;toBottom.style.display=d>320?"flex":"none";});
toBottom.onclick=()=>{thread.scrollTo({top:thread.scrollHeight,behavior:"smooth"});};
document.getElementById("composer").addEventListener("submit",async(e)=>{e.preventDefault();const text=input.value.trim();if(!text)return;input.value="";bubble("user",text);send.disabled=true;try{const r=await fetch("/mini/"+KEY+"/message",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({session,content:text})});const d=await r.json();const replyText=d.reply?(typeof d.reply==="string"?d.reply:(d.reply.content||"")):"";if(replyText)bubble("assistant",replyText);else if(d.error)bubble("assistant",d.error);else if(!d.reply)bubble("assistant","Something went wrong.");}catch(err){bubble("assistant","Connection hiccup. Try again.");}send.disabled=false;input.focus();});
input.addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();document.getElementById("composer").requestSubmit();}});
</script></body></html>`;
}
export function newSessionId():string{return randomUUID();}
