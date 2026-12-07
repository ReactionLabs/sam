import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";

export const riskClasses = ["LOCAL_WRITE","EXTERNAL_WRITE","DESTRUCTIVE","PRODUCTION","FINANCIAL","CREDENTIAL"] as const;
export type RiskClass = typeof riskClasses[number];
export function foldRiskClassName(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
/** The ONE source for why an approval door cannot name
 *  this risk class: the class is a registry name
 *  (riskClasses) a person types at the CLI `approval
 *  request` door, and the ONE seam every request rides,
 *  ApprovalStore.request, refused it with the bare
 *  "Unknown risk class" - echoing no value, naming none
 *  of the six classes, and offering no fold correction,
 *  so a folded name ("financial", "local write",
 *  "local_write") dead-ended. An exact class reads no
 *  blocker. Anything else is refused with the value
 *  echoed, the classes named as the registry, and, when
 *  exactly one class matches the bad value folded for
 *  case and separators, that correction. The "Unknown
 *  risk class" prefix is kept: the store's readers match
 *  it. Both doors throw this text before any approval is
 *  touched. Stored-risk readers stay permissive by
 *  design - a stored approval's risk is read back as
 *  stored, and the SQL CHECK constraint mirrors the
 *  registry and is untouched. Null means the class can
 *  be named. */
export function riskClassBlocker(value: unknown): string | null {
  if (typeof value === "string" && (riskClasses as readonly string[]).includes(value)) return null;
  const target = typeof value === "string" ? foldRiskClassName(value) : "";
  const matches = target ? riskClasses.filter(c => foldRiskClassName(c) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown risk class \"" + String(value) + "\". Risk classes: " + riskClasses.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}
export type ApprovalStatus = "PENDING" | "APPROVED" | "DENIED" | "CONSUMED";
function normalizeApprovalId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function describeApproval(a: Pick<Approval, "id" | "risk" | "status">): string {
  return a.id + " (risk \"" + a.risk + "\", status \"" + a.status + "\")";
}
/** The approval gate for the approval inspect door
 *  (refusal-class sweep, 2026-11-29): CLI `approval inspect
 *  <id>` rode ApprovalStore.get with a raw id in the CLI
 *  door itself, so an unknown id - or a real approval id
 *  typed folded (upper-case, or without its hyphens) - died
 *  on the bare "Approval not found: X", naming no registry
 *  and offering no fold correction, at the door the owner
 *  uses to read back one action-bound approval.
 *  approvalInspectBlocker is the ONE source over the
 *  approvals registry for this door, taking the registry
 *  list in the missionCodeBlocker shape for DB stores: an
 *  exact id in ANY state reads no blocker (inspect is a
 *  pure read, and a consumed or denied approval stays
 *  inspectable - the subagent status lesson); anything else
 *  refuses with the value echoed and the approvals named
 *  as the registry, each described ONLY by id, risk, and
 *  status via describeApproval - an approval's
 *  action_digest is a hash of the owner's action and never
 *  enters a refusal - plus a fold correction when exactly
 *  one approval id matches folded for case and separators
 *  via normalizeApprovalId. findApprovalForInspect
 *  resolves an exact id through the store or throws the
 *  blocker. ApprovalStore.get keeps its undefined contract
 *  for internal callers - the seam stays as it is by
 *  design. Null means the id can be named. */
export function approvalInspectBlocker(approvals: readonly Pick<Approval, "id" | "risk" | "status">[], value: unknown): string | null {
  if (typeof value === "string" && approvals.some(a => a.id === value)) return null;
  const registry = approvals.length ? approvals.map(describeApproval).join(", ") : "none";
  const target = typeof value === "string" ? normalizeApprovalId(value) : "";
  const matches = target ? approvals.filter(a => normalizeApprovalId(a.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown approval \"" + String(value) + "\". Approvals: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
export function findApprovalForInspect(store: ApprovalStore, id: string): Approval {
  const found = store.get(id);
  if (found) return found;
  throw new Error(approvalInspectBlocker(store.listAll(), id) ?? "Unknown approval \"" + id + "\"");
}
export interface Approval {
  id:string; mission_id:string; risk:RiskClass; action_digest:string;
  status:ApprovalStatus; requested_at:number; expires_at:number;
  decided_at:number|null; decided_by:string|null; consumed_at:number|null;
}
function canonical(value:unknown):string {
  if(value===null || typeof value!=="object") {
    if(typeof value==="undefined" || typeof value==="function" || typeof value==="symbol" || typeof value==="bigint") throw new Error("Action must be JSON serializable");
    const result=JSON.stringify(value);
    if(result===undefined)throw new Error("Action must be JSON serializable");
    return result;
  }
  if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
  const obj=value as Record<string,unknown>;
  return "{"+Object.keys(obj).sort().map(key=>JSON.stringify(key)+":"+canonical(obj[key])).join(",")+"}";
}
export function actionDigest(action:unknown):string {
  return createHash("sha256").update(canonical(action)).digest("hex");
}
/** Stored-timestamp grading (adversarial battery, 2026-12-07):
 *  the readers cast each stored row straight to Approval, so
 *  the stamps rode the fold ungraded while expires_at IS the
 *  authorization's lifetime. SQLite's dynamic typing stores a
 *  TEXT value in the INTEGER column without complaint, and in
 *  SQL comparisons TEXT sorts above every integer - so a row
 *  whose expires_at was rewritten as text ("tomorrow") read
 *  `expires_at > now` TRUE forever: an approval that expired
 *  hours earlier decided and consumed cleanly (proven against
 *  the built dist). The status and risk columns carry CHECK
 *  constraints; the stamps carry none, so the grade lives
 *  here: every stamp the readers return must be a safe
 *  integer (decided_at / consumed_at may be null), else the
 *  read dies on this named plain Error, shape only, never a
 *  value. The decide / consume UPDATEs additionally guard
 *  with typeof(expires_at) = 'integer' in their WHERE clause,
 *  so the enforcement seam itself refuses a misshapen row
 *  even for a caller that never reads it first. */
export function assertApprovalShape(approval: Approval): void {
  if (!Number.isSafeInteger(approval.requested_at) || !Number.isSafeInteger(approval.expires_at)
    || (approval.decided_at !== null && !Number.isSafeInteger(approval.decided_at))
    || (approval.consumed_at !== null && !Number.isSafeInteger(approval.consumed_at))) {
    throw new Error("Approval timestamps are not valid approval timestamps");
  }
}
export class ApprovalStore {
  constructor(private readonly db:Database.Database) {
    this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id),
        risk TEXT NOT NULL CHECK(risk IN ('LOCAL_WRITE','EXTERNAL_WRITE','DESTRUCTIVE','PRODUCTION','FINANCIAL','CREDENTIAL')),
        action_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING','APPROVED','DENIED','CONSUMED')),
        requested_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        decided_at INTEGER, decided_by TEXT, consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS approvals_mission ON approvals(mission_id,status);
    `);
  }
  request(missionId:string,risk:RiskClass,action:unknown,now=Date.now(),ttlMs=300_000):Approval {
    const riskBlocker=riskClassBlocker(risk); if(riskBlocker)throw new Error(riskBlocker);
    if(!Number.isSafeInteger(ttlMs)||ttlMs<=0||ttlMs>86_400_000)throw new Error("Invalid approval lifetime");
    const digest=actionDigest(action);
    const row:Approval={id:randomUUID(),mission_id:missionId,risk,action_digest:digest,status:"PENDING",requested_at:now,expires_at:now+ttlMs,decided_at:null,decided_by:null,consumed_at:null};
    this.db.prepare(`INSERT INTO approvals (id,mission_id,risk,action_digest,status,requested_at,expires_at,decided_at,decided_by,consumed_at)
      VALUES (@id,@mission_id,@risk,@action_digest,@status,@requested_at,@expires_at,@decided_at,@decided_by,@consumed_at)`).run(row);
    return row;
  }
  get(id:string):Approval|undefined {
    const row = this.db.prepare("SELECT * FROM approvals WHERE id=?").get(id) as Approval|undefined;
    if (row) assertApprovalShape(row);
    return row;
  }
  list(missionId:string):Approval[] {
    const rows = this.db.prepare("SELECT * FROM approvals WHERE mission_id=? ORDER BY requested_at,id").all(missionId) as Approval[];
    for (const row of rows) assertApprovalShape(row);
    return rows;
  }
  listAll():Approval[] {
    const rows = this.db.prepare("SELECT * FROM approvals ORDER BY requested_at,id").all() as Approval[];
    for (const row of rows) assertApprovalShape(row);
    return rows;
  }
  decide(id:string,actor:string,allow:boolean,now=Date.now()):boolean {
    if(!actor.trim())throw new Error("Approver identity required");
    return this.db.prepare(`UPDATE approvals SET status=?,decided_by=?,decided_at=?
      WHERE id=? AND status='PENDING' AND typeof(expires_at)='integer' AND expires_at>?`)
      .run(allow?"APPROVED":"DENIED",actor,now,id,now).changes===1;
  }
  consume(id:string,missionId:string,risk:RiskClass,action:unknown,now=Date.now()):boolean {
    const digest=actionDigest(action);
    // One-shot, digest-bound authorization. Must be called in the same
    // transaction as the local effect it guards; remote effects need
    // separate reconciliation/idempotency before retries.
    return this.db.prepare(`UPDATE approvals SET status='CONSUMED',consumed_at=?
      WHERE id=? AND mission_id=? AND risk=? AND action_digest=?
      AND status='APPROVED' AND typeof(expires_at)='integer' AND expires_at>?
      AND EXISTS (SELECT 1 FROM missions m WHERE m.id=approvals.mission_id AND m.status='RUNNING')`)
      .run(now,id,missionId,risk,digest,now).changes===1;
  }
}
