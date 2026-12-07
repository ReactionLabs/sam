import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Operatives are capability declarations, never credentials or executable commands. */
export const operativeStates = ["available", "paused", "offline"] as const;
export type OperativeState = typeof operativeStates[number];
export function foldOperativeStateName(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
/** The ONE source for why an operative door cannot name
 *  this state: the state is a registry name
 *  (operativeStates) a person types at the CLI
 *  `operative state` door, and the ONE seam every state
 *  change rides, OperativeRegistry.setState, refused it
 *  with the bare "Invalid operative state" - echoing no
 *  value, naming none of the three states, and offering
 *  no fold correction, so a folded name ("Available",
 *  "off-line", "off_line") dead-ended. An exact state
 *  reads no blocker. Anything else is refused with the
 *  value echoed, the states named as the registry, and,
 *  when exactly one state matches the bad value folded
 *  for case and separators, that correction. The
 *  "Invalid operative state" prefix is kept: its
 *  readers match it. Both doors throw this text before
 *  any operative is touched. Stored-state readers stay
 *  permissive by design - a stored operative's state is
 *  read back as stored, and the SQL CHECK constraint
 *  mirrors the registry and is untouched. Null means
 *  the state can be named. */
export function operativeStateBlocker(value: unknown): string | null {
  if (typeof value === "string" && (operativeStates as readonly string[]).includes(value)) return null;
  const target = typeof value === "string" ? foldOperativeStateName(value) : "";
  const matches = target ? operativeStates.filter(s => foldOperativeStateName(s) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Invalid operative state \"" + String(value) + "\". States: " + operativeStates.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}
export interface Operative {
  id:string; name:string; adapter:string; capabilities:string[];
  state:OperativeState; max_concurrency:number; active_assignments:number;
  last_seen_at:string|null; created_at:string;
}
interface Row {
  id:string; name:string; adapter:string; capabilities_json:string;
  state:OperativeState; max_concurrency:number; active_assignments:number;
  last_seen_at:string|null; created_at:string;
}
function decode(row:Row):Operative {
  return {id:row.id,name:row.name,adapter:row.adapter,
    capabilities:JSON.parse(row.capabilities_json) as string[],state:row.state,
    max_concurrency:row.max_concurrency,active_assignments:row.active_assignments,
    last_seen_at:row.last_seen_at,created_at:row.created_at};
}
const identifier=/^[a-z][a-z0-9._-]{0,63}$/;
/** Operatives must renew liveness; a stale declaration cannot receive new work. */
export const OPERATIVE_HEARTBEAT_TTL_MS=60_000;
export class OperativeRegistry {
  private db:Database.Database;
  constructor(path:string) {
    mkdirSync(dirname(path),{recursive:true});
    this.db=openDatabase(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS operatives (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, adapter TEXT NOT NULL,
        capabilities_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('available','paused','offline')),
        max_concurrency INTEGER NOT NULL CHECK(max_concurrency BETWEEN 1 AND 100),
        active_assignments INTEGER NOT NULL DEFAULT 0 CHECK(active_assignments >= 0),
        last_seen_at TEXT, created_at TEXT NOT NULL
      );
    `);
  }
  register(input:{name:string;adapter:string;capabilities:string[];maxConcurrency?:number}):Operative {
    const {name,adapter}=input;
    const capabilities=[...new Set(input.capabilities)].sort();
    const max=input.maxConcurrency??1;
    if(!identifier.test(name)||!identifier.test(adapter)||capabilities.length===0||
      capabilities.some(c=>!identifier.test(c))||!Number.isInteger(max)||max<1||max>100)
      throw new Error("Invalid operative declaration");
    const record:Row={id:randomUUID(),name,adapter,capabilities_json:JSON.stringify(capabilities),
      state:"offline",max_concurrency:max,active_assignments:0,last_seen_at:null,
      created_at:new Date().toISOString()};
    this.db.prepare(`INSERT INTO operatives
      (id,name,adapter,capabilities_json,state,max_concurrency,active_assignments,last_seen_at,created_at)
      VALUES (@id,@name,@adapter,@capabilities_json,@state,@max_concurrency,@active_assignments,@last_seen_at,@created_at)`).run(record);
    return decode(record);
  }
  list():Operative[] {
    return (this.db.prepare("SELECT * FROM operatives ORDER BY name").all() as Row[]).map(decode);
  }
  setState(id:string,state:OperativeState):boolean {
    const stateBlocker=operativeStateBlocker(state);if(stateBlocker)throw new Error(stateBlocker);
    return this.db.prepare("UPDATE operatives SET state=?,last_seen_at=? WHERE id=?")
      .run(state,state==="available"?new Date().toISOString():null,id).changes===1;
  }
  /** Only an explicitly available operative can renew its liveness. */
  heartbeat(id:string):boolean {
    return this.db.prepare("UPDATE operatives SET last_seen_at=? WHERE id=? AND state='available'")
      .run(new Date().toISOString(),id).changes===1;
  }
  /** Deterministic candidate selection; does not grant tool or execution authority. */
  candidates(required:string[]):Operative[] {
    if(required.length===0||required.some(c=>!identifier.test(c)))throw new Error("Invalid capabilities");
    const cutoff=new Date(Date.now()-OPERATIVE_HEARTBEAT_TTL_MS).toISOString();
    return this.list().filter(o=>o.state==="available"&&o.last_seen_at!==null&&o.last_seen_at>cutoff&&
      o.active_assignments<o.max_concurrency&&required.every(c=>o.capabilities.includes(c)))
      .sort((a,b)=>(a.active_assignments/a.max_concurrency)-(b.active_assignments/b.max_concurrency)
        ||a.name.localeCompare(b.name));
  }
  /** Reserve capacity atomically; caller must separately enforce policy before execution. */
  reserve(id:string):boolean {
    const cutoff=new Date(Date.now()-OPERATIVE_HEARTBEAT_TTL_MS).toISOString();
    return this.db.prepare(`UPDATE operatives SET active_assignments=active_assignments+1
      WHERE id=? AND state='available' AND last_seen_at IS NOT NULL AND last_seen_at>?
      AND active_assignments<max_concurrency`).run(id,cutoff).changes===1;
  }
  release(id:string):boolean {
    return this.db.prepare(`UPDATE operatives SET active_assignments=active_assignments-1
      WHERE id=? AND active_assignments>0`).run(id).changes===1;
  }
  close():void {this.db.close();}
}
export function foldOperativeId(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function describeOperative(operative: Operative): string {
  return operative.id + " (\"" + operative.name + "\", state \"" + operative.state + "\")";
}
/** The ONE source for why the CLI `operative heartbeat`
 *  door cannot name this operative: the door rode
 *  OperativeRegistry.heartbeat with a raw id, and that
 *  seam answers an unknown id with false by contract (the
 *  UPDATE matches no row), so a phantom id, every folded
 *  form of a real operative id (upper-case, or without
 *  its hyphens), and a real operative that is not in the
 *  available state all printed {renewed: false} and
 *  exited 0, byte-identical (scratch proof 2026-12-01),
 *  at the door the owner uses to renew one operative's
 *  liveness by hand - a typo, a missing operative, and a
 *  paused operative read identically. An exact id in any
 *  state reads no blocker. Anything else is refused with
 *  the value echoed and the registry named by id, name,
 *  and state only (an operative's capabilities never
 *  enter a refusal), plus, when exactly one operative id
 *  matches the bad value folded for case and separators
 *  via foldOperativeId, that correction.
 *  findOperativeForHeartbeat resolves through the same
 *  source and rides only the canonical id into
 *  heartbeat, so an exact id for an operative that is
 *  not available still reads {renewed: false} past the
 *  gate, now a true statement about a real operative.
 *  heartbeat keeps its boolean contract for internal
 *  callers (coding-operatives and team-runtime ride it
 *  for an operative named by construction). Null means
 *  the operative can be named. */
function operativeIdBlocker(reg: OperativeRegistry, value: unknown): string | null {
  const items = reg.list();
  if (typeof value === "string" && items.some(o => o.id === value)) return null;
  const registry = items.length ? items.map(describeOperative).join(", ") : "none";
  const target = typeof value === "string" ? foldOperativeId(value) : "";
  const matches = target ? items.filter(o => foldOperativeId(o.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown operative \"" + String(value) + "\". Operatives: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
export function operativeHeartbeatBlocker(reg: OperativeRegistry, value: unknown): string | null {
  return operativeIdBlocker(reg, value);
}
export function findOperativeForHeartbeat(reg: OperativeRegistry, id: string): Operative {
  const found = reg.list().find(o => o.id === id);
  if (found) return found;
  throw new Error(operativeHeartbeatBlocker(reg, id) ?? "Unknown operative \"" + id + "\"");
}
/** The ONE source for why the CLI `operative state`
 *  door cannot name this operative: the door validated
 *  its state argument through operativeStateBlocker but
 *  passed the id raw into OperativeRegistry.setState,
 *  and that seam answers an unknown id with false by
 *  contract (the UPDATE matches no row), so a phantom id
 *  and every folded form of a real operative id (upper-
 *  case, or without its hyphens) printed {updated: false}
 *  and exited 0, byte-identical (scratch proof
 *  2026-12-01), at the door the owner uses to pause,
 *  resume, or offline one operative by hand - a typo and
 *  a missing operative read identically. An exact id in
 *  any state reads no blocker. Anything else is refused
 *  with the value echoed and the registry named by id,
 *  name, and state only (an operative's capabilities
 *  never enter a refusal), plus, when exactly one
 *  operative id matches the bad value folded for case
 *  and separators via foldOperativeId, that correction.
 *  findOperativeForState resolves through the same
 *  source and rides only the canonical id into setState.
 *  The state argument keeps riding operativeStateBlocker
 *  first, so a bad state still refuses before the
 *  registry is opened. setState keeps its boolean
 *  contract for internal callers (a future internal
 *  caller names its operative by construction). Null
 *  means the operative can be named. */
export function operativeStateIdBlocker(reg: OperativeRegistry, value: unknown): string | null {
  return operativeIdBlocker(reg, value);
}
export function findOperativeForState(reg: OperativeRegistry, id: string): Operative {
  const found = reg.list().find(o => o.id === id);
  if (found) return found;
  throw new Error(operativeStateIdBlocker(reg, id) ?? "Unknown operative \"" + id + "\"");
}
/** The ONE source for why the CLI `assignment active`
 *  door cannot name this operative: the door rode
 *  AssignmentLeases.active with a raw id, and that seam
 *  answers an unknown id with [] by contract (the SELECT
 *  matches no row), so a phantom id and every folded
 *  form of a real operative id (upper-case, or without
 *  its hyphens) printed [] and exited 0, byte-identical
 *  to a real operative that simply holds no active
 *  leases (scratch proof 2026-12-01: phantom and folded
 *  both read [] exit 0 while the exact id read its lease
 *  back; live proof the same run: the live registry is
 *  genuinely empty and a phantom still read [] exit 0),
 *  at the door the owner uses to read back one
 *  operative's live leases - a typo and a missing
 *  operative read identically to a true empty. An exact
 *  id in any state reads no blocker. Anything else is
 *  refused with the value echoed and the registry named
 *  by id, name, and state only (an operative's
 *  capabilities never enter a refusal), plus, when
 *  exactly one operative id matches the bad value folded
 *  for case and separators via foldOperativeId, that
 *  correction. findOperativeForAssignmentActive
 *  resolves through the same source and rides only the
 *  canonical id into active, so an exact id with no
 *  active leases still reads [] past the gate, now a
 *  true statement about a real operative. The gate runs
 *  before the leases store is opened, so a refused read
 *  creates no lease store. active keeps its [] contract
 *  for internal callers (it has none today; a future
 *  internal caller names its operative by
 *  construction). Null means the operative can be
 *  named. */
export function operativeAssignmentActiveBlocker(reg: OperativeRegistry, value: unknown): string | null {
  return operativeIdBlocker(reg, value);
}
export function findOperativeForAssignmentActive(reg: OperativeRegistry, id: string): Operative {
  const found = reg.list().find(o => o.id === id);
  if (found) return found;
  throw new Error(operativeAssignmentActiveBlocker(reg, id) ?? "Unknown operative \"" + id + "\"");
}
/** The ONE source for why the CLI `assignment claim`
 *  door cannot name this operative: the door opened the
 *  operative registry and closed it unused, then rode
 *  AssignmentLeases.claim with a raw id, and that seam
 *  answers an unknown id with undefined by contract (the
 *  operative SELECT matches no row), so a phantom id,
 *  every folded form of a real operative id (upper-case,
 *  or without its hyphens), and a real operative that is
 *  simply unavailable all threw the one line "No lease
 *  granted: operative unavailable, at capacity, or task
 *  already claimed" and exited 1, byte-identical (scratch
 *  proof 2026-12-02: phantom, folded, and exact-but-
 *  offline all identical; live proof the same run: the
 *  live registry is genuinely empty and a phantom claim
 *  still threw the generic line), at the door the owner
 *  uses to grant one operative a lease by hand - a typo,
 *  a missing operative, an unavailable operative, a full
 *  operative, and an already-claimed task read
 *  identically. An exact id in any state reads no
 *  blocker. Anything else is refused with the value
 *  echoed and the registry named by id, name, and state
 *  only (an operative's capabilities never enter a
 *  refusal), plus, when exactly one operative id matches
 *  the bad value folded for case and separators via
 *  foldOperativeId, that correction.
 *  findOperativeForAssignmentClaim resolves through the
 *  same source and rides only the canonical id into
 *  claim, so an exact id whose claim is refused by
 *  capacity, availability, or task state still throws
 *  the standing "No lease granted" line past the gate,
 *  now a true statement about a real operative. The
 *  gate runs before the leases store is opened, so a
 *  refused claim creates no lease and no lease store.
 *  claim keeps its undefined contract for internal
 *  callers (coding-operatives and team-runtime ride it
 *  for an operative named by construction). Null means
 *  the operative can be named. */
/** The ONE source for why the CLI `assignment finish`
 *  door cannot name this operative: the door rode
 *  AssignmentLeases.finish with a raw operative id
 *  beside the lease id, and that seam answers an
 *  unknown id with false by contract (the UPDATE
 *  matches no row), so a phantom operative id beside a
 *  real lease printed {finished: false} and exited 0,
 *  byte-identical to a real operative whose finish was
 *  refused on generation (scratch proof 2026-12-02), at
 *  the door the owner uses to close out one operative's
 *  lease by hand - a typo and a missing operative read
 *  identically to an unfinished lease. An exact id in
 *  any state reads no blocker. Anything else is refused
 *  with the value echoed and the registry named by id,
 *  name, and state only (an operative's capabilities
 *  never enter a refusal), plus, when exactly one
 *  operative id matches the bad value folded for case
 *  and separators via foldOperativeId, that correction.
 *  findOperativeForAssignmentFinish resolves through
 *  the same source and rides only the canonical id into
 *  finish, so an exact operative refused past the gate
 *  (the lease is another operative's, or the generation
 *  is stale) still reads {finished: false}, now a true
 *  statement about a real operative. The lease id rides
 *  its own gate in assignment-leases.ts first, so a
 *  refused lease names no operative. finish keeps its
 *  boolean contract for internal callers
 *  (coding-operatives and team-runtime ride it for an
 *  operative named by construction). Null means the
 *  operative can be named. */
export function operativeAssignmentFinishBlocker(reg: OperativeRegistry, value: unknown): string | null {
  return operativeIdBlocker(reg, value);
}
export function findOperativeForAssignmentFinish(reg: OperativeRegistry, id: string): Operative {
  const found = reg.list().find(o => o.id === id);
  if (found) return found;
  throw new Error(operativeAssignmentFinishBlocker(reg, id) ?? "Unknown operative \"" + id + "\"");
}
/** The ONE source for why the CLI `assignment renew`
 *  door cannot name this operative: the door rode
 *  AssignmentLeases.renew with a raw operative id
 *  beside the lease id, and that seam answers an
 *  unknown id with false by contract (the UPDATE
 *  matches no row), so a phantom operative id beside a
 *  real lease printed {renewed: false} and exited 0,
 *  byte-identical to a real operative whose renew was
 *  refused on generation (scratch proof 2026-12-02), at
 *  the door the owner uses to extend one operative's
 *  lease by hand - a typo and a missing operative read
 *  identically to an unrenewed lease. An exact id in
 *  any state reads no blocker. Anything else is refused
 *  with the value echoed and the registry named by id,
 *  name, and state only (an operative's capabilities
 *  never enter a refusal), plus, when exactly one
 *  operative id matches the bad value folded for case
 *  and separators via foldOperativeId, that correction.
 *  findOperativeForAssignmentRenew resolves through
 *  the same source and rides only the canonical id into
 *  renew, so an exact operative refused past the gate
 *  (the lease is another operative's, the generation is
 *  stale, or the operative is no longer available)
 *  still reads {renewed: false}, now a true statement
 *  about a real operative. The lease id rides its own
 *  gate in assignment-leases.ts first, so a refused
 *  lease names no operative. renew keeps its boolean
 *  contract for internal callers (coding-operatives and
 *  team-runtime ride it for an operative named by
 *  construction). Null means the operative can be
 *  named. */
export function operativeAssignmentRenewBlocker(reg: OperativeRegistry, value: unknown): string | null {
  return operativeIdBlocker(reg, value);
}
export function findOperativeForAssignmentRenew(reg: OperativeRegistry, id: string): Operative {
  const found = reg.list().find(o => o.id === id);
  if (found) return found;
  throw new Error(operativeAssignmentRenewBlocker(reg, id) ?? "Unknown operative \"" + id + "\"");
}
export function foldOperativeCapability(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
/** The declared-capability vocabulary: the union of the
 *  capabilities every operative in the registry declared
 *  at register time, sorted. This is the ONE source the
 *  candidates door's gate reads - the vocabulary exists
 *  nowhere else as a runtime value, because register
 *  writes it per operative and candidates filters by it,
 *  so the gate derives it from the registry itself and
 *  the two can never drift. */
export function declaredOperativeCapabilities(reg: OperativeRegistry): string[] {
  return [...new Set(reg.list().flatMap(o => o.capabilities))].sort();
}
function describeDeclaredCapabilities(reg: OperativeRegistry): string {
  const declared = declaredOperativeCapabilities(reg);
  return declared.length ? declared.join(", ") : "none";
}
/** The ONE source for why the CLI `operative candidates`
 *  door cannot name these capabilities: the door rode
 *  OperativeRegistry.candidates with the raw list, and
 *  that seam answers any undeclared capability with []
 *  by contract (the filter matches no operative), so a
 *  phantom capability, a separator-folded form of a
 *  declared capability ("code_review" for
 *  "code-review"), and a declared capability whose
 *  operatives are all offline, paused, stale, or at
 *  capacity all printed [] and exited 0, byte-identical
 *  (scratch proof 2026-12-02: exact "code-review" read
 *  its operative back while "nosuchcap", "code_review",
 *  and the mixed "code-review,nosuchcap" all printed
 *  [] exit 0 - the mixed list even hid the real
 *  operative; the case-folded "Code-Review" died on the
 *  seam's bare "Invalid capabilities", naming no
 *  registry and offering no correction; live proof the
 *  same run: the live registry is genuinely empty and
 *  a phantom still printed [] exit 0), at the door the
 *  owner uses to ask who can take work requiring a
 *  capability - a typo and a missing capability read
 *  identically to nobody being available. An exact
 *  declared capability reads no blocker, in any
 *  operative state. Anything else is refused with the
 *  value echoed and the declared capabilities named
 *  (capability names are the registry keys this door
 *  queries by, so they are the safe fields here; no
 *  operative id, name, adapter, or state enters the
 *  refusal), plus, when exactly one declared capability
 *  matches the bad value folded for case and
 *  separators via foldOperativeCapability, that
 *  correction. The first undeclared capability in the
 *  list is the one refused. An empty list, or an empty
 *  name in it, refuses the same way (the seam's bare
 *  "Invalid capabilities" named nothing).
 *  findCapabilitiesForOperativeCandidates resolves
 *  through the same source and rides only the resolved
 *  canonical capabilities into candidates, so an exact
 *  declared capability whose operatives are all
 *  unavailable still reads [] past the gate, now a
 *  true statement about a declared capability.
 *  candidates keeps its [] / throw contract for
 *  internal callers (it has none today beyond this
 *  door; a future internal caller names its
 *  capabilities by construction). The writer set
 *  graded: every declared capability was written by
 *  OperativeRegistry.register with identifier
 *  validation, deduped and sorted per operative, and
 *  operatives are never deleted (state flips only),
 *  so the union is exactly the stored capability set
 *  and no stored capability is phantomed out. Null
 *  means every capability can be named. */
export function operativeCandidatesBlocker(reg: OperativeRegistry, values: unknown): string | null {
  const declared = declaredOperativeCapabilities(reg);
  if (!Array.isArray(values) || values.length === 0) {
    return "Unknown capability \"\" in operative candidates filter. Declared capabilities: " + (declared.length ? declared.join(", ") : "none");
  }
  for (const value of values) {
    if (typeof value === "string" && declared.includes(value)) continue;
    const target = typeof value === "string" ? foldOperativeCapability(value) : "";
    const matches = target ? declared.filter(c => foldOperativeCapability(c) === target) : [];
    const fix = matches.length === 1 ? matches[0] : null;
    return "Unknown capability \"" + String(value) + "\" in operative candidates filter. Declared capabilities: " + (declared.length ? declared.join(", ") : "none") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
  }
  return null;
}
export function findCapabilitiesForOperativeCandidates(reg: OperativeRegistry, values: string[]): string[] {
  const blocker = operativeCandidatesBlocker(reg, values);
  if (blocker) throw new Error(blocker);
  const declared = declaredOperativeCapabilities(reg);
  return values.map(v => declared.find(c => c === v) as string);
}
export function operativeAssignmentClaimBlocker(reg: OperativeRegistry, value: unknown): string | null {
  return operativeIdBlocker(reg, value);
}
export function findOperativeForAssignmentClaim(reg: OperativeRegistry, id: string): Operative {
  const found = reg.list().find(o => o.id === id);
  if (found) return found;
  throw new Error(operativeAssignmentClaimBlocker(reg, id) ?? "Unknown operative \"" + id + "\"");
}
