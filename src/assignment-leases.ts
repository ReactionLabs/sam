import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { OPERATIVE_HEARTBEAT_TTL_MS } from "./operatives.js";

export interface AssignmentLease {
  id:string; operative_id:string; task_id:string; generation:number;
  expires_at:number; completed_at:number|null;
}
/** Durable capacity reservations. A lease is not permission to execute tools. */
export class AssignmentLeases {
  private db:Database.Database;
  constructor(path:string) {
    mkdirSync(dirname(path),{recursive:true});
    this.db=openDatabase(path);
    this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assignment_leases (
        id TEXT PRIMARY KEY, operative_id TEXT NOT NULL REFERENCES operatives(id),
        task_id TEXT NOT NULL, generation INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS assignment_leases_capacity
        ON assignment_leases(operative_id,expires_at,completed_at);
      CREATE INDEX IF NOT EXISTS assignment_leases_task
        ON assignment_leases(task_id,expires_at,completed_at);
    `);
  }
  /** Atomically reserve a healthy operative and an unclaimed task. */
  claim(operativeId:string,taskId:string,now=Date.now(),ttlMs=30_000):AssignmentLease|undefined {
    if(!taskId.trim()||!Number.isSafeInteger(now)||!Number.isSafeInteger(ttlMs)||ttlMs<1)
      throw new Error("Invalid lease parameters");
    return this.db.transaction(()=>{
      const op=this.db.prepare("SELECT * FROM operatives WHERE id=?").get(operativeId) as
        {state:string;last_seen_at:string|null;max_concurrency:number}|undefined;
      if(!op||op.state!=="available"||!op.last_seen_at||
        Date.parse(op.last_seen_at)<=now-OPERATIVE_HEARTBEAT_TTL_MS)return undefined;
      const capacity=(this.db.prepare(`SELECT COUNT(*) AS n FROM assignment_leases
        WHERE operative_id=? AND completed_at IS NULL AND expires_at>?`).get(operativeId,now) as {n:number}).n;
      if(capacity>=op.max_concurrency)return undefined;
      const existing=this.db.prepare(`SELECT 1 FROM assignment_leases
        WHERE task_id=? AND completed_at IS NULL AND expires_at>?`).get(taskId,now);
      if(existing)return undefined;
      const previous=this.db.prepare(`SELECT COALESCE(MAX(generation),0) AS n
        FROM assignment_leases WHERE task_id=?`).get(taskId) as {n:number};
      const lease:AssignmentLease={id:randomUUID(),operative_id:operativeId,task_id:taskId,
        generation:previous.n+1,expires_at:now+ttlMs,completed_at:null};
      this.db.prepare(`INSERT INTO assignment_leases
        (id,operative_id,task_id,generation,expires_at,completed_at)
        VALUES (@id,@operative_id,@task_id,@generation,@expires_at,@completed_at)`).run(lease);
      return lease;
    })();
  }
  renew(id:string,operativeId:string,generation:number,now=Date.now(),ttlMs=30_000):boolean {
    if(!Number.isSafeInteger(ttlMs)||ttlMs<1)throw new Error("Invalid lease TTL");
    return this.db.prepare(`UPDATE assignment_leases SET expires_at=?
      WHERE id=? AND operative_id=? AND generation=? AND completed_at IS NULL
      AND expires_at>? AND EXISTS (
        SELECT 1 FROM operatives WHERE operatives.id=assignment_leases.operative_id
        AND state='available' AND last_seen_at IS NOT NULL AND
        last_seen_at>?
      )`).run(now+ttlMs,id,operativeId,generation,now,
        new Date(now-OPERATIVE_HEARTBEAT_TTL_MS).toISOString()).changes===1;
  }
  finish(id:string,operativeId:string,generation:number,now=Date.now()):boolean {
    return this.db.prepare(`UPDATE assignment_leases SET completed_at=?
      WHERE id=? AND operative_id=? AND generation=? AND completed_at IS NULL AND expires_at>?`)
      .run(now,id,operativeId,generation,now).changes===1;
  }
  active(operativeId:string,now=Date.now()):AssignmentLease[] {
    return this.db.prepare(`SELECT * FROM assignment_leases
      WHERE operative_id=? AND completed_at IS NULL AND expires_at>? ORDER BY expires_at`)
      .all(operativeId,now) as AssignmentLease[];
  }
  /** The uncapped lease registry enumeration (id, operative,
   *  generation, and state only - a lease's task id never
   *  enters it), oldest expiry first. active() keeps its
   *  per-operative contract for internal callers. */
  leaseRegistry(now=Date.now()):AssignmentLeaseRegistryEntry[] {
    const rows=this.db.prepare(`SELECT * FROM assignment_leases ORDER BY expires_at`)
      .all() as AssignmentLease[];
    return rows.map(l=>({id:l.id,operative_id:l.operative_id,generation:l.generation,
      state:l.completed_at!==null?"completed":l.expires_at<=now?"expired":"active"}));
  }
  close():void {this.db.close();}
}
export interface AssignmentLeaseRegistryEntry {
  id:string; operative_id:string; generation:number;
  state:"active"|"completed"|"expired";
}
export function foldLeaseId(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function describeLease(entry: AssignmentLeaseRegistryEntry): string {
  return entry.id + " (operative \"" + entry.operative_id + "\", generation " + entry.generation + ", state \"" + entry.state + "\")";
}
/** The ONE source for why the CLI `assignment finish`
 *  door cannot name this lease: the door rode
 *  AssignmentLeases.finish with a raw id, and that seam
 *  answers an unknown id with false by contract (the
 *  UPDATE matches no row), so a phantom id and every
 *  folded form of a real lease id (upper-case, or
 *  without its hyphens) printed {finished: false} and
 *  exited 0, byte-identical to a real lease whose
 *  finish was refused on generation (scratch proof
 *  2026-12-02), at the door the owner uses to close out
 *  one operative's lease by hand - a typo and a missing
 *  lease read identically to an unfinished lease. An
 *  exact id in any state (active, completed, expired)
 *  reads no blocker. Anything else is refused with the
 *  value echoed and the registry named by id, operative,
 *  generation, and state only (a lease's task id never
 *  enters a refusal), plus, when exactly one lease id
 *  matches the bad value folded for case and separators
 *  via foldLeaseId, that correction.
 *  findLeaseForAssignmentFinish resolves through the
 *  same source and rides only the canonical id into
 *  finish, so an exact lease whose finish is refused
 *  past the gate (wrong operative or generation, an
 *  already-completed or expired lease) still reads
 *  {finished: false}, now a true statement about a real
 *  lease. finish keeps its boolean contract for
 *  internal callers (coding-operatives and team-runtime
 *  ride it for a lease named by construction). Null
 *  means the lease can be named. */
export function leaseAssignmentFinishBlocker(leases: AssignmentLeases, value: unknown): string | null {
  const items = leases.leaseRegistry();
  if (typeof value === "string" && items.some(l => l.id === value)) return null;
  const registry = items.length ? items.map(describeLease).join(", ") : "none";
  const target = typeof value === "string" ? foldLeaseId(value) : "";
  const matches = target ? items.filter(l => foldLeaseId(l.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown lease \"" + String(value) + "\". Leases: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
export function findLeaseForAssignmentFinish(leases: AssignmentLeases, id: string): AssignmentLeaseRegistryEntry {
  const found = leases.leaseRegistry().find(l => l.id === id);
  if (found) return found;
  throw new Error(leaseAssignmentFinishBlocker(leases, id) ?? "Unknown lease \"" + id + "\"");
}
/** The ONE source for why the CLI `assignment renew`
 *  door cannot name this lease: the door rode
 *  AssignmentLeases.renew with a raw id, and that seam
 *  answers an unknown id with false by contract (the
 *  UPDATE matches no row), so a phantom id and every
 *  folded form of a real lease id (upper-case, or
 *  without its hyphens) printed {renewed: false} and
 *  exited 0, byte-identical to a real lease whose
 *  renew was refused on generation (scratch proof
 *  2026-12-02), at the door the owner uses to extend
 *  one operative's lease by hand - a typo and a missing
 *  lease read identically to an unrenewed lease. An
 *  exact id in any state (active, completed, expired)
 *  reads no blocker. Anything else is refused with the
 *  value echoed and the registry named by id, operative,
 *  generation, and state only (a lease's task id never
 *  enters a refusal), plus, when exactly one lease id
 *  matches the bad value folded for case and separators
 *  via foldLeaseId, that correction.
 *  findLeaseForAssignmentRenew resolves through the
 *  same source and rides only the canonical id into
 *  renew, so an exact lease whose renew is refused past
 *  the gate (wrong operative or generation, an
 *  already-completed or expired lease, an operative no
 *  longer available) still reads {renewed: false}, now
 *  a true statement about a real lease. renew keeps its
 *  boolean contract for internal callers
 *  (coding-operatives and team-runtime ride it for a
 *  lease named by construction). Null means the lease
 *  can be named. */
export function leaseAssignmentRenewBlocker(leases: AssignmentLeases, value: unknown): string | null {
  const items = leases.leaseRegistry();
  if (typeof value === "string" && items.some(l => l.id === value)) return null;
  const registry = items.length ? items.map(describeLease).join(", ") : "none";
  const target = typeof value === "string" ? foldLeaseId(value) : "";
  const matches = target ? items.filter(l => foldLeaseId(l.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown lease \"" + String(value) + "\". Leases: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
export function findLeaseForAssignmentRenew(leases: AssignmentLeases, id: string): AssignmentLeaseRegistryEntry {
  const found = leases.leaseRegistry().find(l => l.id === id);
  if (found) return found;
  throw new Error(leaseAssignmentRenewBlocker(leases, id) ?? "Unknown lease \"" + id + "\"");
}
