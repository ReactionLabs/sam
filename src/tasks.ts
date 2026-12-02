import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

export type TaskStatus = "PENDING" | "READY" | "LEASED" | "SUCCEEDED" | "FAILED" | "CANCELLED";
export interface Task { id:string; mission_id:string; objective:string; status:TaskStatus; lease_owner:string|null; lease_generation:number; lease_expires_at:number|null; attempts:number; created_at:string }
/** Reject invalid or overflowing timestamps before they can corrupt durable leases. */
function leaseExpiry(now:number,ttlMs:number):number {
  if(!Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(ttlMs)||ttlMs<=0||
     !Number.isSafeInteger(now+ttlMs))throw new Error("Invalid lease timestamp or TTL");
  return now+ttlMs;
}
// Failure visibility (gap found 2026-11-15, hourly run
// 03:04 EST): the task store is the TaskScheduler riding
// missions.db - the mission task plan with dependency
// ordering, fenced leases, heartbeat, and completion,
// behind the CLI `task` doors and the offline runner. It
// is the census's odd shape: the only store class that
// takes a raw Database handle instead of a root, so it had
// no ledger of its own to write to, and every touch (the
// constructor's schema exec, add / claim / heartbeat /
// complete, list) threw into whichever catch wrapped the
// call with the seam unnamed - and any reader folding a
// dead store as "no tasks" would silently drop the
// mission's whole plan dressed as an empty list. Now the
// scheduler takes the install root as an optional
// constructor argument, threaded by every production door
// (the CLI's withTasks and both offline-runner
// constructions pass the workspace; OfflineMissionRunner
// passes it through), and its touches own their failure
// when a root is known (the preferences / chats
// precedent): a failed touch ledgers ONE task-store-failed
// line (the constructor's schema exec at phase write,
// because the exec performs the schema writes; list at
// phase read; add / claim / heartbeat / complete at phase
// write; actor sam; the verbatim reason collapsed and
// capped; never any task record - objectives are the
// owner's plan words, not failure data), tags the error,
// and rethrows exactly, so every caller's handling is
// unchanged and reads still fail closed. A touch already
// ledgered gains no second line. A handle-only
// construction (unit tests, scratch harnesses) has no
// install ledger to write to and rethrows bare, exactly
// as before - never dressed as ledgered. Validation and
// data errors (Task objective required, Mission does not
// exist, Mission is terminal, Dependency must belong to
// mission, Invalid worker, the lease / completion
// timestamp refusals) are not store failures and ledger
// nothing. The offline runner's own evidence touches (its
// result read and insert on task_execution_results) are
// the runner's seam, not this store's.
export type TaskStorePhase = "read" | "write";

export function taskStoreFailureSummary(phase: TaskStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Task store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a task-store-failed line carries (census sprint
 * 2026-11-17): recordTaskStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function taskStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordTaskStoreFailure(root: string, phase: TaskStorePhase, error: unknown): void {
  const reason = taskStoreFailureReason(error);
  recordActivity(root, "sam", "task-store-failed", taskStoreFailureSummary(phase, reason));
}

function tagTaskStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { taskStoreLedgered?: boolean }).taskStoreLedgered = true;
  }
}

export function isTaskStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { taskStoreLedgered?: boolean }).taskStoreLedgered === true;
}

const TASK_STORE_VALIDATION = [/^Task objective required$/, /^Mission does not exist$/, /^Mission is terminal$/, /^Dependency must belong to mission$/, /^Invalid worker$/, /^Invalid lease timestamp or TTL$/, /^Invalid completion timestamp$/];

function isTaskStoreValidation(error: unknown): boolean {
  return error instanceof Error && TASK_STORE_VALIDATION.some(re => re.test(error.message));
}

function failTaskStore(root: string | null, phase: TaskStorePhase, error: unknown): never {
  if (root !== null && !isTaskStoreLedgered(error) && !isTaskStoreValidation(error)) recordTaskStoreFailure(root, phase, error);
  if (root !== null && !isTaskStoreValidation(error)) tagTaskStoreLedgered(error);
  throw error;
}

export class TaskScheduler {
  private readonly ledgerRoot: string | null;
  constructor(private readonly db:Database.Database, root?: string) {
    this.ledgerRoot = root ? resolve(root) : null;
    try {
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id),
        objective TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING','READY','LEASED','SUCCEEDED','FAILED','CANCELLED')),
        lease_owner TEXT, lease_generation INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL REFERENCES tasks(id),
        depends_on TEXT NOT NULL REFERENCES tasks(id),
        PRIMARY KEY(task_id,depends_on),
        CHECK(task_id <> depends_on)
      );
      CREATE INDEX IF NOT EXISTS tasks_mission_status ON tasks(mission_id,status);
    `);
    } catch (error) { failTaskStore(this.ledgerRoot, "write", error); }
  }
  private touch<T>(phase:TaskStorePhase, fn:()=>T):T{
    try { return fn(); }
    catch (error) { failTaskStore(this.ledgerRoot, phase, error); }
  }
  add(missionId:string, objective:string, dependsOn:string[]=[]):Task {
    return this.touch("write",()=>{
    if(!objective.trim()) throw new Error("Task objective required");
    return this.db.transaction(()=>{
      const mission=this.db.prepare("SELECT status FROM missions WHERE id=?").get(missionId) as {status:string}|undefined;
      if(!mission) throw new Error("Mission does not exist");
      if(["COMPLETED","FAILED","CANCELLED"].includes(mission.status)) throw new Error("Mission is terminal");
      for(const dep of dependsOn) {
        const found=this.db.prepare("SELECT 1 FROM tasks WHERE id=? AND mission_id=?").get(dep,missionId);
        if(!found) throw new Error("Dependency must belong to mission");
      }
      const task:Task={id:randomUUID(),mission_id:missionId,objective,status:"PENDING",lease_owner:null,lease_generation:0,lease_expires_at:null,attempts:0,created_at:new Date().toISOString()};
      this.db.prepare("INSERT INTO tasks (id,mission_id,objective,status,lease_owner,lease_generation,lease_expires_at,attempts,created_at) VALUES (@id,@mission_id,@objective,@status,@lease_owner,@lease_generation,@lease_expires_at,@attempts,@created_at)").run(task);
      const insert=this.db.prepare("INSERT INTO task_dependencies (task_id,depends_on) VALUES (?,?)");
      for(const dep of dependsOn) insert.run(task.id,dep);
      return task;
    })();
    });
  }
  list(missionId:string):Task[] {
    return this.touch("read",()=>this.db.prepare("SELECT * FROM tasks WHERE mission_id=? ORDER BY created_at,id").all(missionId) as Task[]);
  }
  claim(missionId:string,worker:string,now=Date.now(),ttlMs=30_000):Task|undefined {
    return this.touch("write",()=>{
    if(!worker.trim())throw new Error("Invalid worker");
    const expiresAt=leaseExpiry(now,ttlMs);
    return this.db.transaction(()=>{
      const mission=this.db.prepare("SELECT status FROM missions WHERE id=?").get(missionId) as {status:string}|undefined;
      if(mission?.status!=="RUNNING")return undefined;
      const eligible=this.db.prepare(`
        SELECT t.* FROM tasks t WHERE t.mission_id=?
          AND (t.status='PENDING' OR (t.status='LEASED' AND t.lease_expires_at <= ?))
          AND NOT EXISTS (
            SELECT 1 FROM task_dependencies d JOIN tasks parent ON parent.id=d.depends_on
            WHERE d.task_id=t.id AND parent.status!='SUCCEEDED'
          )
        ORDER BY t.created_at,t.id LIMIT 1
      `).get(missionId,now) as Task|undefined;
      if(!eligible)return undefined;
      this.db.prepare(`
        UPDATE tasks SET status='LEASED', lease_owner=?, lease_generation=lease_generation+1,
        lease_expires_at=?, attempts=attempts+1 WHERE id=?
      `).run(worker,expiresAt,eligible.id);
      return this.db.prepare("SELECT * FROM tasks WHERE id=?").get(eligible.id) as Task;
    })();
    });
  }
  heartbeat(id:string,worker:string,generation:number,now=Date.now(),ttlMs=30_000):boolean {
    return this.touch("write",()=>{
    const expiresAt=leaseExpiry(now,ttlMs);
    const result=this.db.prepare(`
      UPDATE tasks SET lease_expires_at=? WHERE id=? AND status='LEASED'
      AND lease_owner=? AND lease_generation=? AND lease_expires_at>? AND lease_expires_at<?
      AND EXISTS (SELECT 1 FROM missions m WHERE m.id=tasks.mission_id AND m.status='RUNNING')
    `).run(expiresAt,id,worker,generation,now,expiresAt);
    return result.changes===1;
    });
  }
  complete(id:string,worker:string,generation:number,success:boolean,now=Date.now()):boolean {
    return this.touch("write",()=>{
    if(!Number.isSafeInteger(now)||now<0)throw new Error("Invalid completion timestamp");
    const result=this.db.prepare(`
      UPDATE tasks SET status=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?
      AND status='LEASED' AND lease_owner=? AND lease_generation=? AND lease_expires_at>?
      AND EXISTS (SELECT 1 FROM missions m WHERE m.id=tasks.mission_id AND m.status='RUNNING')
    `).run(success?"SUCCEEDED":"FAILED",id,worker,generation,now);
    return result.changes===1;
    });
  }
}

function normalizeDependencyId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function describeDependencyTask(task: Task): string {
  return task.id + " (status \"" + task.status + "\")";
}
/** The dependency gate for the task add door
 *  (refusal-class sweep, 2026-12-02): CLI `task add
 *  --after <ids>` gated its mission code through
 *  missionCodeBlocker but passed the dependency ids raw
 *  into TaskScheduler.add, and that seam answers ANY
 *  unresolvable dep with the one bare line "Dependency
 *  must belong to mission" (the value not echoed, no
 *  registry named, no fold correction), so the CLI died
 *  on that line for a phantom id, for every folded form
 *  of a real task id of the same mission, AND for a real
 *  task of another mission (scratch proof 2026-12-02:
 *  all three byte-identical; the exact id created the
 *  task), at the door the owner uses to plan one
 *  mission's task order by hand. A typo, a missing
 *  task, a folded real dependency, and a cross-mission
 *  dependency dead-ended identically.
 *  taskAddDependencyBlocker is the ONE source over the
 *  mission's own task registry for this door: every dep
 *  that is an exact id of a task of THIS mission reads
 *  no blocker; the first other dep refuses with the
 *  value echoed and this mission's tasks named as the
 *  registry, each described ONLY by id and status via
 *  describeDependencyTask - a task's objective is the
 *  owner's plan words and never enters a refusal - plus
 *  a fold correction when exactly one of this mission's
 *  task ids matches folded for case and separators via
 *  normalizeDependencyId. resolveTaskAddDependencies
 *  resolves the whole list or throws the first blocker,
 *  and the CLI door rides only the resolved canonical
 *  ids into add, the gate running before add so a
 *  refused add creates no task. add keeps its
 *  "Dependency must belong to mission" contract for
 *  internal callers (it has none riding deps today
 *  beyond this door; a future internal caller names its
 *  dependencies by construction) - the seam stays as it
 *  is by design. */
export function taskAddDependencyBlocker(existing: Task[], value: unknown): string | null {
  if (typeof value === "string" && existing.some(t => t.id === value)) return null;
  const registry = existing.length ? existing.map(describeDependencyTask).join(", ") : "none";
  const target = typeof value === "string" ? normalizeDependencyId(value) : "";
  const matches = target ? existing.filter(t => normalizeDependencyId(t.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown dependency \"" + String(value) + "\". Mission tasks: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
export function resolveTaskAddDependencies(existing: Task[], deps: string[]): string[] {
  return deps.map(dep => {
    const blocker = taskAddDependencyBlocker(existing, dep);
    if (blocker) throw new Error(blocker);
    return existing.find(t => t.id === dep)!.id;
  });
}
