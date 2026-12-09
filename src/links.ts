import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { readActivity, recordActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import { errorReason } from "./error-reason.js";

// Links: the only bridge between profiles. Profiles are isolated by default -
// each has its own private memory scope and cannot see another's. A link group
// adds ONE shared scope visible to exactly its members. Law is never shared:
// a link shares memory (facts), never one profile's rules over another.
export interface LinkGroup { id:string; name:string; members:string[]; created_at:string }
function linksPath(root:string){return join(resolve(root),".sam","links.json");}
function linksDbFile(root:string){return join(resolve(root),".sam","links.db");}
// State convergence (UNIFICATION item 4, fourteenth store): the link
// registry is SQLite (.sam/links.db, the connectors pattern), one
// row per link group holding the group's full JSON, rowid order =
// the old file order. The old links.json was rewritten whole on
// every create, member add, member remove, and delete, and its
// writers (the dashboard/chat gate executor and spawn path, and
// the CLI) ran beside visibleScopes readers in every turn process,
// so two writers holding the same snapshot silently lost the
// second one's change - security-shaped here: a removed member
// could resurrect and regain the shared link scope, a deleted
// link could resurrect the same way, and a freshly created link
// could vanish. Here each mutation is a single-row INSERT,
// UPDATE, or DELETE, and connections carry a busy_timeout so a
// writer waits out a peer's transaction instead of dying on
// "database is locked". First open imports a legacy links.json
// in file order and renames it links.json.migrated - imported,
// never deleted; a malformed file, a non-array payload, or an
// over-cap payload imports nothing and is left in place (the
// migrated shape reads it as no links instead of throwing
// "Invalid links registry", the channels precedent - a torn
// file then yields own-scope-only, never wider access). A pure
// read on an install with neither file creates nothing. The P9
// backup snapshots every .sam/*.db generically, so the migrated
// store is carried with no backup change.
function openLinksStore(root:string):Database.Database{
 const dir=join(resolve(root),".sam");
 mkdirSync(dir,{recursive:true,mode:0o700});
 if(lstatSync(dir).isSymbolicLink())throw new Error("Unsafe SAM state directory");
 const db=openDatabase(linksDbFile(root));
 db.exec("CREATE TABLE IF NOT EXISTS link_groups (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
 migrateLegacyLinks(db,root);
 return db;
}
function migrateLegacyLinks(db:Database.Database,root:string):void{
 const {n}=db.prepare("SELECT COUNT(*) AS n FROM link_groups").get() as {n:number};
 if(n>0)return;
 const file=linksPath(root);
 if(!existsSync(file))return;
 let data:unknown;
 try{data=JSON.parse(readFileSync(file,"utf8"));}catch{return;}
 if(!Array.isArray(data)||data.length>100)return;
 const insert=db.prepare("INSERT OR IGNORE INTO link_groups (id, data) VALUES (?, ?)");
 const importAll=db.transaction((rows:unknown[])=>{
  for(const raw of rows){
   if(!raw||typeof raw!=="object")continue;
   const group=raw as Partial<LinkGroup>;
   if(typeof group.id!=="string"||!group.id)continue;
   insert.run(group.id,JSON.stringify(group));
  }
 });
 importAll(data);
 renameSync(file,file+".migrated");
}
function rowToLink(data:string):LinkGroup|null{
 try{const value:unknown=JSON.parse(data);return value&&typeof value==="object"?value as LinkGroup:null;}
 catch{return null;}
}
// Stored id shape grading (gap found 2026-12-09, hourly
// run 12:04 EST): rowToLink cast each stored row's JSON
// straight to LinkGroup with no grades at all, so a
// stored id rode the fold ungraded while id IS the
// link's scope key - visibleScopes mints the shared
// scope "link:" + g.id on every memory read, so a
// misshapen id mints a phantom scope no real link owns,
// and the delete / member / talk registry gates key by
// it. Proven against the built dist on scratch beside
// one clean link: groups stored with id "", " link-x",
// "link-x ", "   ", 42, true, {}, [], null, or 123.5
// all read back raw through links() unnamed (scopes
// "link:", "link:42", "link:[object Object]" minted),
// and a group stored with id absent read back with the
// field silently missing. The writers grade the shape
// by construction - createLink, the only creation
// writer, mints randomUUID(), and the legacy migration
// imports only a record whose id is a non-empty string,
// keyed by that id (its fixtures carry ids like
// "link-1", so a UUID-only grade would refuse legitimate
// migrated records; the grade takes the union of the
// writers' shapes, the mini id precedent) - the read
// fold is the one place it rides bare. The readers
// (links() via readLinks, and findLinkRow - rowToLink's
// only consumers) now grade every returned record
// through assertLinkId (a non-empty string that is its
// own trim passes; anything else dies on "Link id is
// not a valid link id", shape only, never a value - an
// id can be pasted into operator surfaces, so the stored
// value never enters an error), with the grade running
// after both doors' store-touch try closes (the mini
// precedent: a shape failure is not a store failure and
// ledgers no link-failed line of its own), propagating
// plainly into every caller's standing catch.
// updateLinkGroup, addLinkMember, and removeLinkMember
// ride findLinkRow, so a write against a misshapen
// record fails at its read instead of patching blind.
// rowToLink keeps its torn-JSON contract (an
// unparseable row still reads as no link; only a parsed
// record is graded). This opens the links registry
// grading series at its first field.
export function assertLinkId(group:LinkGroup):void{
 const id=(group as {id?:unknown}).id;
 if(typeof id!=="string"||id!==id.trim()||id.length<1)throw new Error("Link id is not a valid link id");
}
// Stored name shape grading (gap found 2026-12-09,
// hourly run 13:04 EST): the id grade above landed at
// 12:04, but a stored name still rode the fold ungraded
// beside it while name IS the link's human label -
// describeLinkGroup prints it into every registry
// refusal on this store (the delete / member / talk
// gates), the CLI links views carry it, and the spawn
// path's link note quotes it. Proven against the built
// dist on scratch beside one clean link: groups stored
// with name "", " alex + blair", "alex + blair ",
// "   ", an 81-char string, 42, true, {}, [], null, or
// 123.5 all read back raw through links() unnamed, and
// a group stored with name absent read back with the
// field silently missing. The writers grade the shape
// by construction - createLink, the only creation
// writer, refuses a name whose trim is empty or whose
// raw length exceeds 80 and stores name.trim(), and
// the legacy migration's fixtures carry ordinary
// trimmed labels inside that shape - the read fold is
// the one place it rides bare. The readers (links()
// via readLinks, and findLinkRow - rowToLink's only
// consumers) now grade every returned record through
// assertLinkName beside assertLinkId (a string that is
// its own trim with length 1..80 passes; anything else
// dies on "Link name is not a valid link name", shape
// only, never a value - a name is a human label pasted
// into operator surfaces, so the stored value never
// enters an error), with the grade running after both
// doors' store-touch try closes (the id precedent: a
// shape failure is not a store failure and ledgers no
// link-failed line of its own), propagating plainly
// into every caller's standing catch. updateLinkGroup,
// addLinkMember, and removeLinkMember ride findLinkRow,
// so a write against a misshapen record fails at its
// read instead of patching blind. rowToLink keeps its
// torn-JSON contract (an unparseable row still reads
// as no link; only a parsed record is graded). This is
// the links registry grading series second field,
// after id.
export function assertLinkName(group:LinkGroup):void{
 const name=(group as {name?:unknown}).name;
 if(typeof name!=="string"||name!==name.trim()||name.length<1||name.length>80)throw new Error("Link name is not a valid link name");
}
// Stored members shape grading (gap found 2026-12-09,
// hourly run 14:04 EST): the id and name grades landed
// at 12:04 and 13:04, but a stored members still rode
// the fold ungraded beside them while members IS the
// link's membership - visibleScopes filters on
// g.members.includes(actor) to mint the shared scope on
// every memory read, the member / talk registry gates
// key by it, and describeLinkGroup prints its length
// into refusals. Proven against the built dist on
// scratch beside one clean link: groups stored with
// members as the string "alexandra" read back raw
// through links() unnamed AND visibleScopes("alex")
// minted that link's scope anyway (String.includes is
// a substring test, so a string members grants the
// scope to any profile whose name is a substring);
// members 42, true, {}, null, or absent read back raw
// and then crashed visibleScopes with a raw TypeError
// ("includes is not a function" / "Cannot read
// properties of undefined"); members ["alex","alex"],
// ["ALEX","sam"], [" alex","sam"], ["","sam"],
// [42,"sam"], [null,"sam"], a 65-char member, or
// ["al ex","sam"] all read back raw unnamed. The
// writers grade the shape by construction - createLink,
// the only creation writer, dedupes its input, refuses
// fewer than two unique members, and checks every
// member through linkProfileBlocker, so each stored
// member is exactly a live profile name: "sam" or an
// agent name, and createAgent binds agent names to
// /^[a-z][a-z0-9._-]{0,63}$/ ("sam" matches it too);
// addLinkMember validates the same way and never pushes
// a duplicate; removeLinkMember only filters, so it can
// legitimately shrink a stored array below two, to one
// or even zero - the grade therefore takes any length,
// uniqueness and the per-member profile-name shape
// being the invariant every writer keeps. The legacy
// migration's fixtures carry ordinary profile names
// (["alex","blair"]) inside that shape. updateLinkGroup
// is a permissive store patch door whose callers ride
// findLinkRow (the name precedent). The readers (links()
// via readLinks, and findLinkRow - rowToLink's only
// consumers) now grade every returned record through
// assertLinkMembers beside assertLinkId and
// assertLinkName (an array of unique strings each
// matching the profile-name shape passes; anything else
// dies on "Link members is not a valid link members",
// shape only, never a value - member lists are scoping
// data, so no stored member ever enters an error), with
// the grade running after both doors' store-touch try
// closes (the id / name precedent: a shape failure is
// not a store failure and ledgers no link-failed line
// of its own), propagating plainly into every caller's
// standing catch. updateLinkGroup, addLinkMember, and
// removeLinkMember ride findLinkRow, so a write against
// a misshapen record fails at its read instead of
// patching blind. rowToLink keeps its torn-JSON
// contract (an unparseable row still reads as no link;
// only a parsed record is graded). This is the links
// registry grading series third field, after id and
// name.
const LINK_MEMBER_RE=/^[a-z][a-z0-9._-]{0,63}$/;
export function assertLinkMembers(group:LinkGroup):void{
 const members=(group as {members?:unknown}).members;
 if(!Array.isArray(members)||members.some(m=>typeof m!=="string"||!LINK_MEMBER_RE.test(m))||new Set(members).size!==members.length)throw new Error("Link members is not a valid link members");
}
// Stored created_at shape grading (gap found 2026-12-09,
// hourly run 15:04 EST): the id, name, and members grades
// landed at 12:04, 13:04, and 14:04, but a stored
// created_at still rode the fold ungraded beside them
// while created_at IS the link's birth stamp - the CLI
// links views carry the whole record, so the stamp is
// served raw as the group's true creation time. Proven
// against the built dist on scratch beside one clean
// link: groups stored with created_at 42, "",
// "not-a-date", null, true, {}, [], or 123.5 all read
// back raw through links() unnamed (a stored 42 parses
// through Date.parse to the year 2042 - the mini
// created_at grade's coercion lesson - and every other
// misshape parses to NaN), a group stored with
// created_at absent read back with the field silently
// missing, and updateLinkGroup rewrote the record with
// the misshapen stamp preserved. The writers grade the
// shape by construction - createLink, the only creation
// writer, stamps new Date().toISOString(); the legacy
// migration imports records as stored and its fixtures
// carry ISO stamps; updateLinkGroup spreads the stored
// record - the read fold is the one place it rides
// bare. The readers (links() via readLinks, and
// findLinkRow - rowToLink's only consumers) now grade
// every returned record through assertLinkCreatedAt
// beside assertLinkId, assertLinkName, and
// assertLinkMembers (a string Date.parse reads to a
// finite time passes - the mini created_at grade's
// shape: shape plus parseability, never a value ruling,
// so a parseable string passes even when it is not the
// writers' ISO form; anything else dies on "Link
// created_at is not a valid timestamp", shape only,
// never a value - the stamp never enters an error),
// with the grade running after both doors' store-touch
// try closes (the id / name / members precedent: a
// shape failure is not a store failure and ledgers no
// link-failed line of its own), propagating plainly
// into every caller's standing catch. updateLinkGroup,
// addLinkMember, and removeLinkMember ride findLinkRow,
// so a write against a misshapen record fails at its
// read instead of preserving the misshape. rowToLink
// keeps its torn-JSON contract (an unparseable row
// still reads as no link; only a parsed record is
// graded). This is the links registry grading series
// fourth field, after id, name, and members, and closes
// that registry's grading series.
export function assertLinkCreatedAt(group:LinkGroup):void{
 const createdAt=(group as {created_at?:unknown}).created_at;
 if(typeof createdAt!=="string"||!Number.isFinite(Date.parse(createdAt)))throw new Error("Link created_at is not a valid timestamp");
}
function storeExists(root:string):boolean{
 return existsSync(linksDbFile(root))||existsSync(linksPath(root));
}
// Failure visibility (gap found 2026-11-14, hourly run
// 11:04 EST): links() is the one read door for the link
// registry - the ONLY bridge between profiles - and
// visibleScopes rides it to decide, on every memory read,
// which scopes an actor may see. Every touch was unguarded:
// the direct readers (the CLI links list, collab's
// linkExchange, own-tools' sam_ask_linked lookup) threw raw
// on a dead store, and visibleScopes threw raw into three
// different fates (recall.ts ledgered it as a recall failure
// with the links seam unnamed, memory-recall threw raw to
// its caller, the memory tools dressed it as an ordinary
// tool error) - which failure mode a surface got depended
// on which catch happened to wrap the call, and none named
// the store. Now the read door owns its touch (the bindings
// / dashboard-config precedent): a failed open/read ledgers
// ONE link-failed line (phase read for the direct readers,
// actor sam, "Link read failed: <reason>"; phase resolve
// when visibleScopes is the caller, which passes its actor
// as context, actor the requesting actor, "Link resolve
// failed for <actor>: <reason>"; the verbatim reason
// collapsed and capped; never any link record - group names
// and member lists are scoping data, not failure data),
// tags the error, and rethrows exactly, so every caller's
// handling is unchanged (recall still ledgers its own
// assemble seam, the turn-failed two-line precedent; the
// memory tools still return their tool error; linkExchange
// still throws). An absent store still reads [] / own-scope
// only with no line and creates nothing, and torn row
// payloads still parse forgiving - only the store touch is
// guarded.
export type LinkPhase = "read" | "resolve";

export function linkFailureSummary(phase: LinkPhase, actor: string, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  if (phase === "resolve") return ("Link resolve failed for " + actor + ": " + clean).slice(0, 200);
  return ("Link read failed: " + clean).slice(0, 200);
}

/**
 * The reason a link-failed line carries (census sprint
 * 2026-11-17): recordLinkFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function linkFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordLinkFailure(root: string, phase: LinkPhase, actor: string, error: unknown): void {
  const reason = linkFailureReason(error);
  recordActivity(root, phase === "resolve" ? actor : "sam", "link-failed", linkFailureSummary(phase, actor, reason));
}

// The link failed history scorecard (2026-11-23, the
// measured-proof series): the link registry ledgers every
// failed read door touch as a "link-failed" line through the
// ONE writer above (linkFailureSummary, two fixed shapes:
// read, whose ledger actor is sam by the writer's own rule,
// and resolve, naming the requesting actor) - but the class
// was never folded, so how often the scope decision itself
// died was invisible in aggregate; visibleScopes rides this
// door on every memory read, so a dead resolve degrades
// recall and memory surfaces while their own failure lines
// never name the links seam. The parser learns only the
// writer's fixed shapes: a read line with a non-empty reason,
// and a resolve line with a single-token actor and a
// non-empty reason, the actor and the reason consumed and
// never printed. A line from any other kind never parses.
// The fold is counts only: no stamp, no actor, no reason, no
// verbatim summary - distinct actors surface as a number only
// (a read line's actor is sam, exactly as the writer ledgers it).
export function parseLinkFailedSummary(summary: string): { phase: LinkPhase; actor: string } | null {
  const read = /^Link read failed: ([\s\S]+)$/.exec(summary);
  if (read) return (read[1] ?? "").trim() ? { phase: "read" as const, actor: "sam" } : null;
  const m = /^Link resolve failed for (\S+): ([\s\S]+)$/.exec(summary);
  if (!m) return null;
  const actor = (m[1] ?? "").trim();
  const reason = m[2] ?? "";
  if (!actor || !reason.trim()) return null;
  return { phase: "resolve" as const, actor };
}

export function linkFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" });
  let failed = 0;
  let read = 0;
  let resolve = 0;
  let unparseable = 0;
  const actors = new Set<string>();
  for (const line of lines) {
    const parsed = parseLinkFailedSummary(line.summary);
    if (parsed) { failed += 1; if (parsed.phase === "read") read += 1; else resolve += 1; actors.add(parsed.actor); continue; }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Link failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(read) + " read");
  parts.push(String(resolve) + " resolve");
  parts.push(String(actors.size) + " distinct actors");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

function tagLinkLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { linkLedgered?: boolean }).linkLedgered = true;
  }
}

export function isLinkLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { linkLedgered?: boolean }).linkLedgered === true;
}

function failLink(root: string, phase: LinkPhase, actor: string, error: unknown): never {
  if (!isLinkLedgered(error)) recordLinkFailure(root, phase, actor, error);
  tagLinkLedgered(error);
  throw error;
}

function readLinks(root:string,phase:LinkPhase,actor:string):LinkGroup[]{
 if(!storeExists(root))return [];
 let db:Database.Database;
 try{ db=openLinksStore(root); }catch(error){ failLink(root,phase,actor,error); }
 let items:LinkGroup[]=[];
 try{
  const rows=db!.prepare("SELECT data FROM link_groups ORDER BY rowid").all() as Array<{data:string}>;
  for(const row of rows){const group=rowToLink(row.data);if(group)items.push(group);}
 }catch(error){ failLink(root,phase,actor,error); }
 finally{ db!.close(); }
 // The id, name, members, and created_at grades (see
 // assertLinkId / assertLinkName / assertLinkMembers /
 // assertLinkCreatedAt) run after the store touch
 // closes, so a shape failure ledgers no link-failed
 // line of its own.
 for(const group of items){ assertLinkId(group); assertLinkName(group); assertLinkMembers(group); assertLinkCreatedAt(group); }
 return items;
}
export function links(root:string):LinkGroup[]{
 return readLinks(root,"read","sam");
}
function findLinkRow(root:string,id:string):LinkGroup|null{
 if(!storeExists(root))return null;
 const db=openLinksStore(root);
 let group:LinkGroup|null=null;
 try{
  const row=db.prepare("SELECT data FROM link_groups WHERE id = ?").get(id) as {data:string}|undefined;
  group=row?rowToLink(row.data):null;
 }finally{db.close();}
 // The id, name, members, and created_at grades (see
 // assertLinkId / assertLinkName / assertLinkMembers /
 // assertLinkCreatedAt) run after the store touch
 // closes, so a shape failure ledgers no link-failed
 // line of its own.
 if(group){ assertLinkId(group); assertLinkName(group); assertLinkMembers(group); assertLinkCreatedAt(group); }
 return group;
}
function insertLinkRow(root:string,item:LinkGroup):void{
 const db=openLinksStore(root);
 try{db.prepare("INSERT INTO link_groups (id, data) VALUES (?, ?)").run(item.id,JSON.stringify(item));}
 finally{db.close();}
}
function updateLinkRow(root:string,item:LinkGroup):void{
 const db=openLinksStore(root);
 try{db.prepare("UPDATE link_groups SET data = ? WHERE id = ?").run(JSON.stringify(item),item.id);}
 finally{db.close();}
}
// The store's update door (the updateConnector precedent): patch one
// link group by id through the store's own shape. Returns the updated
// group, or null when no such group exists - and a miss on an
// install with no store at all creates nothing.
export function updateLinkGroup(root:string,id:string,patch:Partial<LinkGroup>):LinkGroup|null{
 if(!storeExists(root))return null;
 const current=findLinkRow(root,id);
 if(!current)return null;
 const next:LinkGroup={...current,...patch,id:current.id};
 updateLinkRow(root,next);
 return next;
}
function normalizeLinkProfileName(name:string):string{
 return name.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"");
}
/** The ONE source carrying the link door's profile refusal
 *  text (per-field audit, 2026-11-25): createLink and
 *  addLinkMember checked members through a boolean helper
 *  and refused with the bare "Unknown profile: X" - it
 *  named no registry and offered no fold correction, while
 *  every sibling profile door names both. linkProfileBlocker
 *  carries the refusal text (valid profiles listed, fold
 *  correction when exactly one matches); both member checks
 *  throw it, so the operator CLI links doors and the ONE
 *  gate executor's spawn-link path (which rides createLink)
 *  all refuse in the same words before anything is linked.
 *  The gate already lived at this store (both checks threw
 *  here, and createLink's callers rely on that), so nothing
 *  about permissiveness changes - only the refusal's shape. */
export function linkProfileBlocker(root:string,profile:string):string|null{
 const db=new ChatStore(root);
 let names:string[];
 try{names=["sam",...db.agents().map(a=>a.name).filter(n=>n!=="sam")];}finally{db.close();}
 if(names.includes(profile))return null;
 const target=normalizeLinkProfileName(profile??"");
 const matches=target?names.filter(n=>normalizeLinkProfileName(n)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Unknown profile \""+profile+"\" in link detail. Valid profiles: "+names.join(", ")+(fix?". Did you mean \""+fix+"\"?":"");
}
export function createLink(root:string,name:string,members:string[]):LinkGroup{
 if(!name.trim()||name.length>80)throw new Error("Invalid link name");
 const unique=[...new Set(members)];
 if(unique.length<2)throw new Error("A link needs at least two members");
 for(const member of unique){const blocker=linkProfileBlocker(root,member);if(blocker)throw new Error(blocker);}
 const group:LinkGroup={id:randomUUID(),name:name.trim(),members:unique,created_at:new Date().toISOString()};
 insertLinkRow(root,group);return group;
}
export function addLinkMember(root:string,id:string,member:string):LinkGroup{
 const blocker=linkProfileBlocker(root,member);if(blocker)throw new Error(blocker);
 const group=findLinkRow(root,id);
 if(!group)throw new Error("Link not found");
 if(!group.members.includes(member)){group.members.push(member);updateLinkRow(root,group);}
 return group;
}
export function removeLinkMember(root:string,id:string,member:string):LinkGroup{
 const group=findLinkRow(root,id);
 if(!group)throw new Error("Link not found");
 group.members=group.members.filter(m=>m!==member);
 updateLinkRow(root,group);return group;
}
export function deleteLink(root:string,id:string):boolean{
 if(!storeExists(root))return false;
 const db=openLinksStore(root);
 try{
  const result=db.prepare("DELETE FROM link_groups WHERE id = ?").run(id);
  return result.changes>0;
 }finally{db.close();}
}
function normalizeLinkId(id:string):string{
 return id.toLowerCase().replace(/[^a-z0-9]+/g,"");
}
function describeLinkGroup(g:LinkGroup):string{
 return g.id+" (name \""+g.name+"\", "+g.members.length+" members)";
}
/** The link gate for the links delete door
 *  (refusal-class sweep, 2026-11-28): every registry's
 *  remove and revoke door now reads its registry through
 *  a fold-corrected ONE source, but CLI `links delete
 *  <id>` rode deleteLink alone and carried no
 *  description, so an unknown id - or a real id typed
 *  folded (upper-case, or without its hyphens, the two
 *  ways a UUID gets copied out of a `links list`) -
 *  silently returned {deleted:false}, naming nothing, at
 *  the door that removes the ONLY bridge between
 *  profiles: a delete the owner believes landed leaves
 *  the link in force (two profiles keep sharing one
 *  memory level the owner thinks is closed), and one
 *  that never existed read exactly the same. One shape
 *  differs from the revoke doors gated before it: a
 *  delete REMOVES the row, so an already-deleted id
 *  leaves no record and cannot be distinguished from
 *  never-existed - the refusal names the current
 *  registry either way, and a repeat delete is loud
 *  instead of a silent false. Links carry no human name
 *  of their own beyond the group's label: the id IS the
 *  key, so the registry this door names is the link
 *  groups themselves, each described ONLY by id, name,
 *  and member COUNT - a group's member list is scoping
 *  data and never enters a refusal, this module's own
 *  failure discipline. linkDeleteBlocker is now the ONE
 *  source over the link registry alone for this door
 *  (an exact live id reads no blocker; anything else
 *  refuses with the value echoed, the link groups named
 *  as the registry, and a fold correction when exactly
 *  one link id matches folded for case and separators
 *  via normalizeLinkId); findLink resolves a live exact
 *  id or throws it, and the CLI delete door resolves
 *  through findLink before anything is deleted.
 *  deleteLink keeps its boolean contract for internal
 *  callers - the store seam stays permissive by design. */
export function linkDeleteBlocker(root:string,id:string):string|null{
 const items=links(root);
 const exact=items.find(g=>g.id===id);
 if(exact)return null;
 const registry=items.length?items.map(describeLinkGroup).join(", "):"none recorded";
 const target=normalizeLinkId(id??"");
 const matches=target?items.filter(g=>normalizeLinkId(g.id)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Link not found: \""+id+"\". Link groups: "+registry+(fix?". Did you mean \""+fix.id+"\"?":"");
}
export function findLink(root:string,id:string):LinkGroup{
 const blocker=linkDeleteBlocker(root,id);
 if(blocker)throw new Error(blocker);
 const found=links(root).find(g=>g.id===id);
 if(!found)throw new Error(linkDeleteBlocker(root,id)??"Link not found: \""+id+"\"");
 return found;
}
/** The link gate for the links member doors
 *  (refusal-class sweep, 2026-11-28): the delete door on
 *  this registry reads the registry through findLink, but
 *  CLI `links add <id> <member>` and `links remove <id>
 *  <member>` rode addLinkMember / removeLinkMember
 *  directly with a raw id, so an unknown or folded id died
 *  on the bare "Link not found" - no registry, no fold
 *  correction - at the doors that change WHO shares the
 *  one memory level. The remove door was worse: it never
 *  validated the member at all, so removing a profile that
 *  is not in the group (an unknown name, or a real member
 *  typed folded) silently returned the group unchanged -
 *  a removal the owner believes landed leaves that
 *  profile still linked, and a folded real member read
 *  exactly the same as a removed one. Both CLI doors now
 *  resolve the id through findLink (linkDeleteBlocker,
 *  the ONE source over the link registry) before anything
 *  changes, and the remove door additionally resolves the
 *  member through linkMemberRemoveBlocker, the ONE source
 *  over THIS group's membership for this door: an exact
 *  member reads no blocker; anything else refuses with
 *  the value echoed and the group described ONLY by id,
 *  name, and member count (describeLinkGroup - the delete
 *  door's discipline: a group's member list is scoping
 *  data and never enters a refusal beyond the one fold
 *  correction, when exactly one member matches folded for
 *  case and separators via normalizeLinkProfileName).
 *  findLinkMemberToRemove resolves the group and member
 *  or throws. addLinkMember / removeLinkMember keep their
 *  contracts for internal callers (their store tests pin
 *  the bare "Link not found" throw) - the store seam
 *  stays permissive by design. */
export function linkMemberRemoveBlocker(root:string,id:string,member:string):string|null{
 const group=links(root).find(g=>g.id===id);
 if(!group)return linkDeleteBlocker(root,id);
 if(group.members.includes(member))return null;
 const target=normalizeLinkProfileName(member??"");
 const matches=target?group.members.filter(m=>normalizeLinkProfileName(m)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Profile \""+member+"\" is not a member of link "+describeLinkGroup(group)+(fix?". Did you mean \""+fix+"\"?":"");
}
export function findLinkMemberToRemove(root:string,id:string,member:string):{group:LinkGroup;member:string}{
 const group=findLink(root,id);
 const blocker=linkMemberRemoveBlocker(root,group.id,member);
 if(blocker)throw new Error(blocker);
 return {group,member};
}
/** The link gate for the links talk door
 *  (refusal-class sweep, 2026-11-30): the add, remove,
 *  and delete doors on this registry all read it
 *  through a fold-corrected ONE source, but CLI
 *  `links talk <id> <from> <to> <message>` rode
 *  linkExchange in collab.ts with a raw id and raw
 *  speaker names, so an unknown or folded id died on
 *  the bare "Link not found" - the value not even
 *  echoed, no registry named, no fold correction -
 *  and a speaker who is not a member, or a real
 *  member typed folded, died on the bare "Both
 *  profiles must belong to the link", which cannot
 *  tell an unknown name from a folded member. Talk
 *  is the consequential door of the family: it runs
 *  a real model turn as the responder and creates
 *  the link chat when none exists, so a miss the
 *  owner cannot diagnose is a turn that never ran.
 *  The door now resolves FIRST through
 *  linkTalkBlocker: the id through linkDeleteBlocker
 *  (the registry's ONE source) and each speaker,
 *  from before to, through linkMemberRemoveBlocker
 *  (the ONE source over a group's membership - the
 *  refusal describes the group only by id, name, and
 *  member count, with the fold correction when
 *  exactly one member matches). findLinkForTalk
 *  resolves the group and both speakers or throws.
 *  linkExchange keeps its bare contract for internal
 *  callers (the sam_ask_linked own tool rides it with
 *  ids and names from its own turn); its
 *  self-exchange and message-shape refusals are
 *  informative and stay its own answers. */
export function linkTalkBlocker(root:string,id:string,from:string,to:string):string|null{
 const group=links(root).find(g=>g.id===id);
 if(!group)return linkDeleteBlocker(root,id);
 for(const who of [from,to]){
  const memberBlocker=linkMemberRemoveBlocker(root,group.id,who);
  if(memberBlocker)return memberBlocker;
 }
 return null;
}
export function findLinkForTalk(root:string,id:string,from:string,to:string):{group:LinkGroup;from:string;to:string}{
 const group=findLink(root,id);
 const blocker=linkTalkBlocker(root,group.id,from,to);
 if(blocker)throw new Error(blocker);
 return {group,from,to};
}
// The scopes one actor may read: its own level plus every link it belongs to.
// The core actor "sam" owns the core level. A named profile NEVER sees the
// core, and never sees another profile's private scope, linked or not.
export function visibleScopes(root:string,actor:string):string[]{
 const own=actor==="sam"?"core":"profile:"+actor;
 const shared=readLinks(root,"resolve",actor).filter(g=>g.members.includes(actor)).map(g=>"link:"+g.id);
 return [own,...shared];
}
