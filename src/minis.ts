import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { ChatStore } from "./chats.js";
import { addHeartbeatJob } from "./heartbeat.js";
import { connectors, connectorPinId, normalizeConnectorPinName } from "./connectors.js";
import { recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

// Minis: a mini is a scoped SAM spawned for one person. Under the hood it is a
// profile plus a registry record, and everything SAM has learned to scope by
// profile snaps to it: the mini's turns only ever load its own chats, its own
// standing law, and the one connector pinned to its profile. A mini cannot see
// another mini's law, chats, or data source, because every read path in the
// engine is keyed by the profile name the mini owns.
// Spawning is one act: profile + welcome chat + optional starter heartbeat +
// registry entry. The registry is what the owner console lists; the profile is
// what the engine runs.
export interface Mini { id:string; name:string; person:string; created_at:string }
function minisPath(root:string){return join(resolve(root),".sam","minis.json");}
function minisDbFile(root:string){return join(resolve(root),".sam","minis.db");}
// State convergence (UNIFICATION item 4, fifteenth store): the minis
// registry is SQLite (.sam/minis.db, the links pattern), one row per
// mini holding the mini's full JSON, rowid order = the old file
// order. The old minis.json was rewritten whole on every spawn and
// every remove, and its writers (the ONE gate's spawn executor and
// the CLI) ran beside minis() readers in the dashboard status build,
// the door handler, and every spawn validation, so two writers
// holding the same snapshot silently lost the second one's change -
// a freshly spawned mini could vanish from the registry (an
// orphaned profile no console lists and no door serves) and a
// removed mini could resurrect under a concurrent spawn's save.
// Here each mutation is a single-row INSERT or DELETE, and
// connections carry a busy_timeout so a writer waits out a peer's
// transaction instead of dying on "database is locked". First open
// imports a legacy minis.json in file order and renames it
// minis.json.migrated - imported, never deleted; a malformed file,
// a non-array payload, or an over-cap payload imports nothing and
// is left in place (the migrated shape reads it as no minis instead
// of throwing "Invalid minis registry", the episodes precedent -
// strictly more forgiving for a registry the console and doors
// read on every request). A pure read on an install with neither
// file creates nothing. The P9 backup snapshots every .sam/*.db
// generically, so the migrated store is carried with no backup
// change.
// Failure visibility (gap found 2026-11-14, hourly run
// 23:04 EST): the minis registry holds one row per scoped
// SAM - its id, profile name, and person - and every touch
// opened it raw. minis() rides the dashboard status build,
// the door handler, self-audit, spawn validation, and the
// CLI; the writes ride spawn, update, and remove (the ONE
// gate's spawn executor among them). A dead minis.db threw
// into whichever catch wrapped the call with the seam
// unnamed, and no mini-store-failed kind existed, so the
// class was uncountable, and any reader folding a dead store
// as "no minis" would silently drop every scoped SAM dressed
// as an empty registry - an orphaned profile no console
// lists and no door serves. Now the store's touches own
// their failure (the loops / failover precedent): a failed
// touch ledgers ONE mini-store-failed line (phase read for
// minis / findMiniRow, write for insertMiniRow /
// updateMiniRow / removeMini's delete; actor sam; the
// verbatim reason collapsed and capped; never any mini
// record - names and persons are people's data, not failure
// data), tags the error, and rethrows exactly, so every
// caller's handling is unchanged and reads still fail
// closed. A touch already ledgered by an inner door keeps
// its one line and gains no second (updateMini and
// removeMini ride the read + write doors; spawnMini's
// ChatStore and heartbeat writes are other stores' seams
// and are never dressed as this one). Validation errors
// (invalid mini name / person, Mini already exists, the
// spawn-detail refusals) are not store failures and ledger
// nothing. An absent store still reads empty with no line
// and creates nothing, and torn row payloads still parse
// forgiving - only the store touch is guarded.
export type MiniStorePhase = "read" | "write";

export function miniStoreFailureSummary(phase: MiniStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Mini store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a mini-store-failed line carries (census sprint
 * 2026-11-17): recordMiniStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function miniStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordMiniStoreFailure(root: string, phase: MiniStorePhase, error: unknown): void {
  const reason = miniStoreFailureReason(error);
  recordActivity(root, "sam", "mini-store-failed", miniStoreFailureSummary(phase, reason));
}

function tagMiniStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { miniStoreLedgered?: boolean }).miniStoreLedgered = true;
  }
}

export function isMiniStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { miniStoreLedgered?: boolean }).miniStoreLedgered === true;
}

const MINI_STORE_VALIDATION = [/^Invalid mini name$/, /^Invalid person$/, /^Mini already exists$/, /^Invalid spawn/, /^Cannot spawn/];

function isMiniStoreValidation(error: unknown): boolean {
  return error instanceof Error && MINI_STORE_VALIDATION.some(re => re.test(error.message));
}

function failMiniStore(root: string, phase: MiniStorePhase, error: unknown): never {
  if (!isMiniStoreLedgered(error) && !isMiniStoreValidation(error)) recordMiniStoreFailure(root, phase, error);
  if (!isMiniStoreValidation(error)) tagMiniStoreLedgered(error);
  throw error;
}

function openMinisGuarded(root: string, phase: MiniStorePhase): Database.Database {
  try { return openMinisStore(root); }
  catch (error) { failMiniStore(root, phase, error); }
}

function openMinisStore(root:string):Database.Database{
 const dir=join(resolve(root),".sam");
 mkdirSync(dir,{recursive:true,mode:0o700});
 if(lstatSync(dir).isSymbolicLink())throw new Error("Unsafe SAM state directory");
 const db=openDatabase(minisDbFile(root));
 db.exec("CREATE TABLE IF NOT EXISTS minis (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
 migrateLegacyMinis(db,root);
 return db;
}
function migrateLegacyMinis(db:Database.Database,root:string):void{
 const {n}=db.prepare("SELECT COUNT(*) AS n FROM minis").get() as {n:number};
 if(n>0)return;
 const file=minisPath(root);
 if(!existsSync(file))return;
 let data:unknown;
 try{data=JSON.parse(readFileSync(file,"utf8"));}catch{return;}
 if(!Array.isArray(data)||data.length>50)return;
 const insert=db.prepare("INSERT OR IGNORE INTO minis (id, data) VALUES (?, ?)");
 const importAll=db.transaction((rows:unknown[])=>{
  for(const raw of rows){
   if(!raw||typeof raw!=="object")continue;
   const mini=raw as Partial<Mini>;
   if(typeof mini.id!=="string"||!mini.id)continue;
   insert.run(mini.id,JSON.stringify(mini));
  }
 });
 importAll(data);
 renameSync(file,file+".migrated");
}
function rowToMini(data:string):Mini|null{
 try{const value:unknown=JSON.parse(data);return value&&typeof value==="object"?value as Mini:null;}
 catch{return null;}
}
export const miniNamePattern=/^[a-z][a-z0-9._-]{0,63}$/;
// Stored name shape grading (gap found 2026-12-06, hourly run
// 18:04 EST, proven in that run's research): rowToMini casts
// each stored row's JSON straight to Mini, so name rode the
// fold ungraded while name IS the mini's profile - the scoped
// SAM's identity every read path keys on (the dashboard finds
// the mini record by exact name, the mini door builds its
// served names from minis(), spawn validation's duplicate
// check compares exact names, and the status payload and
// self-audit print the names raw). Beside one clean control,
// minis stored with name "SAM" and 42 read back raw through
// minis() and through updateMini's findMiniRow read - a
// phantom profile in the registry the console lists and the
// doors serve, and a folded stored "ALEX" would not even
// block a fresh spawn of "alex", whose profile already
// exists. The writers grade the shape by construction
// (spawnMini refuses any name failing miniNamePattern) -
// the read fold is the one place it rides bare. The readers
// (minis() and findMiniRow - rowToMini's only consumers)
// now grade every returned record through assertMiniName
// (a string matching the writers' own miniNamePattern
// passes; anything else dies on "Mini name is not a valid
// mini name", shape only, never the value), with the grade
// running after both doors' store-touch try closes (the
// channels / bindings precedent: a shape failure is not a
// store failure and ledgers no mini-store-failed line of
// its own), propagating plainly into every caller's
// standing catch. updateMini and removeMini ride the graded
// reads, so a write against a misshapen record fails at its
// read instead of patching or deleting blind. Per-record
// isolation is impossible by the fold's own logic: minis()
// folds the whole registry into the door names, the status
// payload, and spawn validation, so a skipped record would
// silently drop a scoped SAM from all of them. rowToMini
// keeps its torn-JSON contract (an unparseable row still
// reads as no mini; only a parsed record is graded). A
// stored name that is well-formed but names a removed
// profile keeps its standing read (the grade is shape, not
// registry existence).
export function assertMiniName(mini:Mini):void{
 if(typeof mini.name!=="string"||!miniNamePattern.test(mini.name))throw new Error("Mini name is not a valid mini name");
}
// Stored person shape grading (gap found 2026-12-07, hourly
// run 04:04 EST, proven in that run's research): rowToMini
// casts each stored row's JSON straight to Mini, so person
// rode the fold ungraded while person IS the mini's human -
// the person the scoped SAM serves, printed raw by the
// dashboard status payload and the manage rail, served by
// the mini door page as the person's own name, and echoed
// by the spawn result line. Beside one clean control, minis
// stored with person 42, "", whitespace only, a 200-char
// string, null, an absent person, and an untrimmed padded
// string all read back raw through minis() and through
// updateMini's findMiniRow read. The writers grade the
// shape by construction (spawnMini refuses a person that
// is blank after trim or over 80 chars and stores only the
// trimmed value) - the read fold is the one place it rides
// bare. The readers (minis() and findMiniRow - rowToMini's
// only consumers) now grade every returned record through
// assertMiniPerson beside assertMiniName (the writers' own
// stored shape passes: a string that is its own trim,
// non-empty, at most 80 chars; anything else dies on "Mini
// person is not a valid mini person", shape only, never
// the value - a person is people's data and never enters
// an error), with the grade running after both doors'
// store-touch try closes (the name grade's precedent: a
// shape failure is not a store failure and ledgers no
// mini-store-failed line of its own), propagating plainly
// into every caller's standing catch. updateMini and
// removeMini ride the graded reads, so a write against a
// misshapen record fails at its read instead of patching
// or deleting blind. rowToMini keeps its torn-JSON
// contract (an unparseable row still reads as no mini;
// only a parsed record is graded).
export function assertMiniPerson(mini:Mini):void{
 if(typeof mini.person!=="string"||mini.person!==mini.person.trim()||mini.person.length<1||mini.person.length>80)throw new Error("Mini person is not a valid mini person");
}
// Stored id shape grading (gap found 2026-12-07, hourly run
// 14:04 EST, proven in that run's research): rowToMini casts
// each stored row's JSON straight to Mini, so id rode the
// fold ungraded while id IS the mini record's own identity
// token - findMini resolves a mini by exact id before
// falling back to name, miniRemoveBlocker lists every mini
// as name (id), and removeMini's DELETE keys on the
// record's own id field, NOT the row's storage key, so a
// record whose stored id diverges from its row key is a
// mini no id lookup can find and no removal can delete.
// Beside one clean control, minis stored with id 42, "",
// " sam", null, true, {}, [], and an absent id all read
// back raw through minis() (the registry listing prints
// the phantom id raw), findMini by the mini's real UUID
// died "Mini not found" while listing the phantom,
// removeMini returned false with the row still present,
// and for true / {} / [] removeMini died on raw SQLite
// bind errors. The writers grade the shape by
// construction - spawnMini mints crypto.randomUUID(),
// and the legacy migration imports any record whose id
// is a non-empty string, keyed by that id (the store
// suite's migrated fixtures carry ids like "mini-1", so
// a UUID-only grade would refuse legitimate migrated
// records; the grade takes the union of the writers'
// shapes) - the read fold is the one place it rides
// bare. The readers (minis() and findMiniRow -
// rowToMini's only consumers) now grade every returned
// record through assertMiniId beside assertMiniName and
// assertMiniPerson (a non-empty string that is its own
// trim passes - the migration's floor and the chatId
// grade's shape; anything else dies on "Mini id is not
// a valid mini id", shape only, never the value - the
// id never enters an error), with the grade running
// after both doors' store-touch try closes (the name
// grade's precedent: a shape failure is not a store
// failure and ledgers no mini-store-failed line of its
// own), propagating plainly into every caller's
// standing catch. updateMini and removeMini ride the
// graded reads, so a write or removal against a
// misshapen record fails at its read instead of
// silently missing its row or dying on a raw bind
// error. rowToMini keeps its torn-JSON contract (an
// unparseable row still reads as no mini; only a parsed
// record is graded). A stored id that is a well-shaped
// string for a different mini keeps its standing read
// (the grade is shape, not registry membership).
export function assertMiniId(mini:Mini):void{
 if(typeof mini.id!=="string"||mini.id!==mini.id.trim()||mini.id.length<1)throw new Error("Mini id is not a valid mini id");
}
// Stored created_at shape grading (gap found 2026-12-07,
// hourly run 15:04 EST, proven in that run's research):
// rowToMini casts each stored row's JSON straight to
// Mini, so created_at rode the fold ungraded while
// created_at IS the mini record's creation stamp - the
// status payload spreads the whole record into the
// dashboard status JSON every console consumer reads, so
// the stamp is served raw as the record's true creation
// time. Beside one clean control, minis stored with
// created_at 42, "", "not-a-date", null, true, {}, [],
// and an absent created_at all read back raw through
// minis() and findMini (a stored 42 parses through
// Date.parse to the year 2042 - the delivery queuedAt
// coercion lesson - and every other misshape parses to
// NaN), and updateMini rewrote the record with the
// misshapen stamp preserved. The writers grade the
// shape by construction (spawnMini stamps new
// Date().toISOString(); the legacy migration imports
// records as stored and its fixtures carry ISO stamps) -
// the read fold is the one place it rides bare. The
// readers (minis() and findMiniRow - rowToMini's only
// consumers) now grade every returned record through
// assertMiniCreatedAt beside assertMiniName,
// assertMiniPerson, and assertMiniId (a string
// Date.parse reads to a finite time passes - the door
// session updated_at grade's shape: shape plus
// parseability, never a value ruling, so a parseable
// string passes even when it is not the writers' ISO
// form; anything else dies on "Mini created_at is not a
// valid timestamp", shape only, never the value - the
// stamp never enters an error), with the grade running
// after both doors' store-touch try closes (the name
// grade's precedent: a shape failure is not a store
// failure and ledgers no mini-store-failed line of its
// own), propagating plainly into every caller's standing
// catch. updateMini and removeMini ride the graded
// reads, so a write or removal against a misshapen
// record fails at its read instead of preserving the
// misshape. rowToMini keeps its torn-JSON contract (an
// unparseable row still reads as no mini; only a parsed
// record is graded). This is the minis registry's
// fourth graded field, after name, person, and id, and
// closes that registry's grading series.
export function assertMiniCreatedAt(mini:Mini):void{
 if(typeof mini.created_at!=="string"||!Number.isFinite(Date.parse(mini.created_at)))throw new Error("Mini created_at is not a valid timestamp");
}
function storeExists(root:string):boolean{
 return existsSync(minisDbFile(root))||existsSync(minisPath(root));
}
export function minis(root:string):Mini[]{
 if(!storeExists(root))return [];
 const db=openMinisGuarded(root,"read");
 let items:Mini[]=[];
 try{
  const rows=db.prepare("SELECT data FROM minis ORDER BY rowid").all() as Array<{data:string}>;
  for(const row of rows){const mini=rowToMini(row.data);if(mini)items.push(mini);}
 }catch(error){failMiniStore(root,"read",error);}
 finally{db.close();}
 // The name, person, id, and created_at grades (see
 // assertMiniName / assertMiniPerson / assertMiniId /
 // assertMiniCreatedAt) run after the store touch
 // closes: a shape failure is not a store failure and
 // ledgers no mini-store-failed line of its own.
 for(const mini of items){assertMiniName(mini);assertMiniPerson(mini);assertMiniId(mini);assertMiniCreatedAt(mini);}
 return items;
}
function findMiniRow(root:string,id:string):Mini|null{
 if(!storeExists(root))return null;
 const db=openMinisGuarded(root,"read");
 let found:Mini|null=null;
 try{
  const row=db.prepare("SELECT data FROM minis WHERE id = ?").get(id) as {data:string}|undefined;
  found=row?rowToMini(row.data):null;
 }catch(error){failMiniStore(root,"read",error);}
 finally{db.close();}
 // The name, person, id, and created_at grades (see
 // assertMiniName / assertMiniPerson / assertMiniId /
 // assertMiniCreatedAt) run after the store touch
 // closes, exactly as in minis(): no mini-store-failed
 // line of their own.
 if(found){assertMiniName(found);assertMiniPerson(found);assertMiniId(found);assertMiniCreatedAt(found);}
 return found;
}
function insertMiniRow(root:string,item:Mini):void{
 const db=openMinisGuarded(root,"write");
 try{db.prepare("INSERT INTO minis (id, data) VALUES (?, ?)").run(item.id,JSON.stringify(item));}
 catch(error){failMiniStore(root,"write",error);}
 finally{db.close();}
}
function updateMiniRow(root:string,item:Mini):void{
 const db=openMinisGuarded(root,"write");
 try{db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(item),item.id);}
 catch(error){failMiniStore(root,"write",error);}
 finally{db.close();}
}
// The store's update door (the updateLinkGroup precedent): patch one
// mini by id through the store's own shape. Returns the updated
// mini, or null when no such mini exists - and a miss on an install
// with no store at all creates nothing.
export function updateMini(root:string,id:string,patch:Partial<Mini>):Mini|null{
 if(!storeExists(root))return null;
 const current=findMiniRow(root,id);
 if(!current)return null;
 const next:Mini={...current,...patch,id:current.id};
 updateMiniRow(root,next);
 return next;
}
export interface SpawnMiniInput { name:string; person:string; instructions:string; model?:string|null; connectorId?:string|null; starterHeartbeat?:boolean }
export function spawnMini(root:string,input:SpawnMiniInput):Mini{
  if(!miniNamePattern.test(input.name))throw new Error("Invalid mini name");
  if(!input.person.trim()||input.person.length>80)throw new Error("Invalid person");
  const existing=minis(root);
  if(existing.some(m=>m.name===input.name))throw new Error("Mini already exists");
  const db=new ChatStore(root);
  let welcomeChatId:string;
  try{
    db.createAgent(input.name,input.instructions,{model:input.model??null,connectorId:input.connectorId??null});
    welcomeChatId=db.create("Meet "+input.person.trim(),input.name).id;
  }finally{db.close();}
  if(input.starterHeartbeat){
    addHeartbeatJob(root,input.name+" daily digest",1440,input.name,
      "Write a short daily digest for "+input.person.trim()+": anything new in your chats with them, anything you are watching on their behalf, and one line on what you will keep an eye on next. Keep it under 10 lines. If nothing happened, say so in one line.",null);
  }
  const mini:Mini={id:randomUUID(),name:input.name,person:input.person.trim(),created_at:new Date().toISOString()};
  insertMiniRow(root,mini);
  void welcomeChatId;
  return mini;
}
export interface SpawnSpec { name:string; person:string; instructions:string; model:string|null; connectorId:string|null; starterHeartbeat:boolean }
/** The ONE source carrying the spawn door's connector refusal
 *  text (refusal-class sweep, 2026-11-27): validateSpawnDetail,
 *  the ONE seam every gated spawn rides (proposal time in
 *  proposeAction and execution time in decideAction, both for
 *  a chat proposal and the dashboard gate), checked the pin by
 *  exact id only and refused with the bare "Cannot spawn: no
 *  connector with id X exists on this install" - naming none
 *  of the connectors this install holds and offering no fold
 *  correction, so a spawn naming its connector the way a
 *  person does (its registered NAME, "Second Shift" or
 *  "nines" - the dashboard's own create-agent prompt asks for
 *  the connector NAME) dead-ended as an unexecutable card,
 *  even though the sibling CLI spawn door reads the same
 *  registry through connectorPinBlocker and accepts a name or
 *  an id. spawnConnectorBlocker is now that ONE source for
 *  this door: an exact id OR an exact registered name reads
 *  no blocker (validateSpawnDetail resolves a passing name to
 *  the connector's id through connectorPinId, the CLI door's
 *  own resolver, so the stored pin is always the id); anything
 *  else is refused with the value echoed, the standing
 *  "Cannot spawn: no connector with id" prefix kept (its
 *  readers match it, and the mini-store validation class keys
 *  on the Cannot spawn prefix), the registered connectors
 *  named as the registry in the connector-pin's own name (id)
 *  form, and a fold correction when exactly one registered
 *  name matches folded for case and separators (the
 *  connector-pin fold, separators stripped). Stored profile
 *  connector pins stay permissive by design - a connector
 *  removed after a profile names it keeps its stored pin, and
 *  the store readers never re-validate it. */
export function spawnConnectorBlocker(root:string,value:unknown):string|null{
 if(value===null||value===undefined||value==="")return null;
 if(typeof value==="string"&&connectorPinId(root,value))return null;
 const known=connectors(root);
 const target=typeof value==="string"?normalizeConnectorPinName(value):"";
 const matches=target?known.filter(c=>normalizeConnectorPinName(c.name)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Cannot spawn: no connector with id \""+String(value)+"\" exists on this install. Valid connectors: "+(known.length?known.map(c=>c.name+" ("+c.id+")").join(", "):"none registered")+(fix?". Did you mean \""+fix.name+"\" ("+fix.id+")?":"");
}
/** Proposal-time validation for a kind "spawn" detail (the team build,
 *  Dip 2026-11-10): the owner is never shown a spawn card that cannot
 *  execute. The name must be a fresh profile name - not "sam", not an
 *  existing scoped agent, not an existing profile of any kind - the
 *  person and the standing instructions must be real, and a connector
 *  pin must name a connector this install actually holds. Execution
 *  re-validates, so a name taken between proposal and approval fails
 *  the card instead of colliding. */
export function validateSpawnDetail(root:string,detail:string):SpawnSpec{
  let raw:Record<string,unknown>;
  try{raw=JSON.parse(detail) as Record<string,unknown>;}catch{throw new Error("Invalid spawn detail: not JSON");}
  const name=typeof raw.name==="string"?raw.name:"";
  if(!/^[a-z][a-z0-9._-]{0,63}$/.test(name))throw new Error("Invalid spawn name: a lowercase profile name (letters, digits, . _ -), starting with a letter");
  if(name==="sam")throw new Error("Invalid spawn name: 'sam' is the core profile and already exists");
  const person=typeof raw.person==="string"?raw.person.trim():"";
  if(!person||person.length>80)throw new Error("Invalid spawn person: name who or what the new agent serves (1 to 80 chars)");
  const instructions=typeof raw.instructions==="string"?raw.instructions.trim():"";
  if(!instructions||instructions.length>4000)throw new Error("Invalid spawn instructions: the new agent's standing orders (1 to 4000 chars)");
  if(minis(root).some(m=>m.name===name))throw new Error("Cannot spawn '" + name + "': an agent with that name already exists");
  const db=new ChatStore(root);
  try{if(db.agents().some(a=>a.name===name))throw new Error("Cannot spawn '" + name + "': a profile with that name already exists");}finally{db.close();}
  const model=typeof raw.model==="string"&&raw.model.trim()?raw.model.trim():null;
  if(model&&model.length>120)throw new Error("Invalid spawn model pin (max 120 chars)");
  const rawConnector=typeof raw.connectorId==="string"&&raw.connectorId.trim()?raw.connectorId.trim():null;
  const connectorBlocker=rawConnector?spawnConnectorBlocker(root,rawConnector):null;
  if(connectorBlocker)throw new Error(connectorBlocker);
  const connectorId=rawConnector?connectorPinId(root,rawConnector):null;
  return {name,person,instructions,model,connectorId,starterHeartbeat:raw.starterHeartbeat===true};
}
export function normalizeMiniName(value:string):string{
 return (value??"").toLowerCase().replace(/[^a-z0-9]+/g,"");
}
/** The ONE source for why a mini door cannot pick this
 *  mini for REMOVAL: the value names no mini in the
 *  registry, so a door acting on it would act on nothing -
 *  and the remove door, riding removeMini's boolean alone,
 *  said exactly that ({removed:false}) and nothing more,
 *  naming none of the minis the store holds. Minis are
 *  spawned by name, listed by name, and served through
 *  doors by name, yet `sam minis remove` took an exact
 *  name ONLY, accepted no id, and carried no description
 *  at all (the heartbeat-remove shape). miniDoorBlocker
 *  is NOT this source: it is the door registry, which
 *  includes "sam" (the core itself gets a door), and the
 *  core is not a mini and must never read as removable -
 *  this registry is the minis alone. A value reads no
 *  blocker when it names a mini by exact id OR by exact
 *  name. Anything else is refused with the minis listed
 *  as name (id) and, when exactly one mini name matches
 *  the bad value folded for case and separators, that
 *  correction. The CLI remove door resolves through
 *  findMini, which throws this text before anything is
 *  removed. removeMini keeps its boolean contract (false
 *  on a miss) for internal callers - the store seam stays
 *  permissive by design. Null means the mini can be named. */
export function miniRemoveBlocker(root:string,idOrName:string):string|null{
 const known=minis(root);
 if(known.some(m=>m.id===idOrName||m.name===idOrName))return null;
 const target=normalizeMiniName(idOrName??"");
 const matches=target?known.filter(m=>normalizeMiniName(m.name)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Mini not found: \""+idOrName+"\". Minis: "+(known.length?known.map(m=>m.name+" ("+m.id+")").join(", "):"none registered")+(fix?". Did you mean \""+fix.name+"\" ("+fix.id+")?":"");
}
export function findMini(root:string,idOrName:string):Mini{
 const found=minis(root).find(m=>m.id===idOrName)??minis(root).find(m=>m.name===idOrName);
 if(!found)throw new Error(miniRemoveBlocker(root,idOrName)??("Mini not found: "+idOrName));
 return found;
}
export function removeMini(root:string,name:string):boolean{
  if(!storeExists(root))return false;
  const target=minis(root).find(m=>m.name===name);
  if(!target)return false;
  const db=openMinisGuarded(root,"write");
  try{
    const result=db.prepare("DELETE FROM minis WHERE id = ?").run(target.id);
    return result.changes>0;
  }catch(error){failMiniStore(root,"write",error);}
  finally{db.close();}
}
