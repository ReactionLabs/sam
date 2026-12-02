import Database from "better-sqlite3";
import {TaskScheduler} from "./tasks.js";
import {type ExecutionAdapter, type ExecutionEvidence, type ExecutionRequest, verifyExecutionEvidence} from "./execution.js";

export interface TaskRegistryEntry { id:string; status:string }
export interface StoredExecution {
  task_id:string; mission_id:string; worker_id:string; lease_generation:number;
  adapter_id:string; request_id:string; outcome:string; output:string;
  output_sha256:string; completed_at:string;
}
/** Offline execution boundary. Completion and evidence persistence share one SQLite transaction. */
export class OfflineMissionRunner {
  private readonly tasks:TaskScheduler;
  constructor(private readonly db:Database.Database, private readonly clock:()=>number=Date.now, root?:string) {
    this.tasks=new TaskScheduler(db, root);
    db.exec(`CREATE TABLE IF NOT EXISTS task_execution_results (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id),
      mission_id TEXT NOT NULL REFERENCES missions(id),
      worker_id TEXT NOT NULL, lease_generation INTEGER NOT NULL,
      adapter_id TEXT NOT NULL, request_id TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('SUCCEEDED','FAILED')),
      output TEXT NOT NULL, output_sha256 TEXT NOT NULL, completed_at TEXT NOT NULL
    )`);
  }
  result(taskId:string):StoredExecution|undefined {
    return this.db.prepare("SELECT * FROM task_execution_results WHERE task_id=?").get(taskId) as StoredExecution|undefined;
  }
  /** Every task in the registry, oldest first, described by
   *  id and status only: the enumeration the result gate
   *  reads (TaskScheduler.list keeps its per-mission contract
   *  for planning callers). */
  taskRegistry():TaskRegistryEntry[] {
    return this.db.prepare("SELECT id,status FROM tasks ORDER BY created_at,id").all() as TaskRegistryEntry[];
  }
  /** Only one task is claimed. Never retry a failed adapter automatically. */
  async runOne(missionId:string,workerId:string,adapter:ExecutionAdapter,now=this.clock(),ttlMs=30_000):Promise<StoredExecution|undefined> {
    if(adapter.id!=="local-echo-test") throw new Error("Only the explicit offline test adapter is permitted");
    const lease=this.tasks.claim(missionId,workerId,now,ttlMs);
    if(!lease)return undefined;
    const request:ExecutionRequest={missionId,taskId:lease.id,workerId,leaseGeneration:lease.lease_generation,objective:lease.objective};
    let evidence:ExecutionEvidence;
    try { evidence=await adapter.execute(request); }
    catch { throw new Error("Offline adapter failed; lease will expire for explicit recovery"); }
    if(!verifyExecutionEvidence(evidence,request))throw new Error("Invalid execution evidence; task remains leased");
    const completedAt=Date.parse(evidence.completedAt);
    const finishedAt=this.clock();
    if(!Number.isSafeInteger(finishedAt)||finishedAt<now)throw new Error("Invalid runner completion clock");
    if(!Number.isFinite(completedAt)||completedAt<now||completedAt>finishedAt)
      throw new Error("Evidence completion time outside execution window");
    return this.db.transaction(()=>{
      if(!this.tasks.complete(lease.id,workerId,lease.lease_generation,evidence.outcome==="SUCCEEDED",finishedAt))
        throw new Error("Lease expired, superseded or mission no longer running; evidence not persisted");
      this.db.prepare(`INSERT INTO task_execution_results
        (task_id,mission_id,worker_id,lease_generation,adapter_id,request_id,outcome,output,output_sha256,completed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(lease.id,missionId,workerId,lease.lease_generation,adapter.id,
        evidence.requestId,evidence.outcome,evidence.output,evidence.outputSha256,evidence.completedAt);
      return this.result(lease.id)!;
    })();
  }
}

function normalizeTaskId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function describeTask(entry: TaskRegistryEntry): string {
  return entry.id + " (status \"" + entry.status + "\")";
}
/** The task gate for the task result door (refusal-class
 *  sweep, 2026-12-01): CLI `task result <task-id>` rode
 *  OfflineMissionRunner.result with a raw id, and that seam
 *  answers an unknown id with undefined by contract, so the
 *  CLI printed {status: "NO_RESULT"} and exited 0 for a
 *  phantom id, for every folded form of a real task id, AND
 *  for a real task that simply has not run yet (scratch
 *  proof 2026-12-01: all three printed NO_RESULT exit 0,
 *  byte-identical), at the door the owner uses to read back
 *  one task's persisted verified offline evidence. A typo, a
 *  missing task, and an unrun task read identically.
 *  taskResultBlocker is the ONE source over the task
 *  registry for this door: an exact id in ANY status reads
 *  no blocker (a task with no persisted result still reads
 *  NO_RESULT past the gate, now a true statement about a
 *  real task); anything else refuses with the value echoed
 *  and the tasks named as the registry, each described ONLY
 *  by id and status via describeTask - a task's objective is
 *  the owner's words and never enters a refusal - plus a
 *  fold correction when exactly one task id matches folded
 *  for case and separators via normalizeTaskId.
 *  findTaskForResult resolves an exact id or throws the
 *  blocker, and the CLI door rides the resolved canonical
 *  id into result. result keeps its undefined contract for
 *  internal callers (runOne rides it for its own
 *  just-completed lease, its task named by construction) -
 *  the seam stays as it is by design. */
export function taskResultBlocker(runner: OfflineMissionRunner, value: unknown): string | null {
  const items = runner.taskRegistry();
  if (typeof value === "string" && items.some(t => t.id === value)) return null;
  const registry = items.length ? items.map(describeTask).join(", ") : "none";
  const target = typeof value === "string" ? normalizeTaskId(value) : "";
  const matches = target ? items.filter(t => normalizeTaskId(t.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown task \"" + String(value) + "\". Tasks: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
export function findTaskForResult(runner: OfflineMissionRunner, id: string): TaskRegistryEntry {
  const found = runner.taskRegistry().find(t => t.id === id);
  if (found) return found;
  throw new Error(taskResultBlocker(runner, id) ?? "Unknown task \"" + id + "\"");
}
