import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { ChatStore, chatCodingListBlocker, findChatForCodingList } from "./chats.js";
import { readActivity, recordActivity } from "./activity.js";
import { codeRoot, codeWrites, type CodeWriteRecord } from "./code.js";
import { codeRootGitBlocker, commitTaskPaths, prepareTaskBranch, type CodingGitState } from "./git-work.js";
import { listChanges, verificationStatus } from "./verification.js";
import { errorReason } from "./telegram.js";
import type { GoldfishRecord } from "./goldfish.js";

/**
 * The coding loop (Phase D item 3, Dip's coder program C3, ordered
 * after C1/C2 hands and riding the harness verify-on-stop ledger).
 *
 * C1/C2 gave SAM hands inside one turn; nothing carried a coding
 * task across iterations, and a turn could claim done over
 * unverified writes with nothing contradicting it. This loop is
 * the carrier: a coding task is queued from a chat (sam_coding_task)
 * or the CLI, drained by the heartbeat tick on the deep background
 * route, and each iteration is a real turn in the task's own chat
 * instructed to plan, edit through sam_code, run build + test, and
 * treat a failure as data for the next iteration - not as a stop.
 *
 * The loop never grades its own work: after every turn it reads
 * the verify-on-stop ledger (verification.ts). The task closes
 * DONE only when the changes it made are verified (a fresh build
 * AND test pass after the last change) - or when it made no
 * changes at all, which the summary says plainly. Failed or
 * unverified work feeds the next iteration's prompt, naming
 * exactly what is missing; exhausting the iteration cap closes
 * the task BLOCKED, never done, with the state named. The close
 * posts one summary into the chat - outcome, iterations,
 * verification state, and every write's diff from the C1 ledger -
 * so the owner reads the whole result where they asked for it.
 *
 * Self-review (Phase D item 4, coder C5): verification alone no
 * longer closes a task with changes. Once an iteration verifies,
 * the goldfish verifier (goldfish.ts - fresh context: spec + diff
 * + Pattern Catalog, no conversation history) reviews the task's
 * diff. A PASS closes done; a BLOCK is data like a failed test -
 * its findings ride the next iteration's prompt - and exhausting
 * the cap under a block closes BLOCKED. A review that cannot run
 * at all (no catalog, moved-on source, reviewer unconfigured)
 * also closes BLOCKED, never done: unreviewed work is not done.
 * The production drains (heartbeat tick, coding drain CLI) always
 * wire the real reviewer; a drain wired without one is a test or
 * an operator's explicit local run, and the task record says
 * which through its review field.
 *
 * Git discipline (Phase D item 5, coder C4): when the code root
 * is a git repository, a task works on a sam/<task> branch made
 * for it alone (git-work.ts) - a tree dirty before the task
 * starts refuses and the task closes blocked, because SAM never
 * sweeps the owner's uncommitted work into its branch. After
 * each iteration the loop commits exactly that iteration's C1
 * writes locally on the task branch; a task whose writes are not
 * all committed cannot close done. A non-git code root records
 * mode "none" and behaves exactly as before. Push stays a
 * separate owner-approved act (the ONE gate's git-push kind);
 * this loop never pushes and never opens a PR.
 *
 * Fences kept: the code root is the operator's designation (a task
 * cannot queue without one, and the loop can never move it), all
 * writes ride C1's confined hands, and all verify runs ride C2's
 * allowlist - the chat git commands stay read-only.
 */

export type CodingStatus = "queued" | "running" | "done" | "blocked" | "failed";
export interface CodingChange { path: string; created: boolean; addedLines: number; removedLines: number }
export interface CodingTask {
  id: string; actor: string; chatId: string; spec: string; title: string;
  status: CodingStatus; iterations: number; maxIterations: number;
  createdAt: string; startedAt: string | null; finishedAt: string | null;
  result: string | null; verification: string | null; changes: CodingChange[];
  /** C5 self-review outcome: "PASS: <summary>", "BLOCK: <summary>",
   *  "unavailable: <reason>", or null (no review ran - a task with
   *  no changes, or a drain wired without a reviewer). Legacy
   *  records predate the field and read as undefined. */
  review?: string | null;
  /** C4 git discipline state: the task's sam/<task> branch, its
   *  local commits, and any write paths not yet committed. Legacy
   *  records predate the field and read as undefined. */
  git?: CodingGitState | null;
}
const MAX_OPEN = 10;
const MAX_ITERATIONS_CAP = 5;
const DEFAULT_MAX_ITERATIONS = 3;
const STALE_RUNNING_MS = 60 * 60000;
const SUMMARY_DIFF_BUDGET = 6_000;

function codingFile(root: string): string { return join(resolve(root), ".sam", "coding.json"); }
function codingDbFile(root: string): string { return join(resolve(root), ".sam", "coding.db"); }
// Failure visibility (gap found 2026-11-15, hourly run
// 17:04 EST): the coding store holds the C3 loop's queue -
// each task's spec, status, iterations, verification,
// review, and C4 git state - and every touch opened it
// raw. listCodingTasks / codingSummary ride the dashboard
// status payload, the CLI overview, and the drain;
// getCodingTask and the row writes ride the drain's
// transitions and the CLI coding verbs. A dead coding.db
// threw into whichever catch wrapped the call with the
// seam unnamed, and no coding-store-failed kind existed
// (coding-failed is the loop's task-outcome class, a
// different seam), so the class was uncountable, and any
// reader folding a dead store as "no tasks" would
// silently empty the queue dressed as an idle loop - a
// running task's record gone from every surface while
// its writes sit in the code root. Now the store's
// touches own their failure (the loops precedent): a
// failed touch ledgers ONE coding-store-failed line
// (phase read for listCodingTasks / getCodingTask, write
// for insertCodingTask / updateCodingTaskRow and every
// mutation door riding them; actor sam; the verbatim
// reason collapsed and capped; never any task record -
// specs and results are the owner's words, not failure
// data), tags the error, and rethrows exactly, so every
// caller's handling is unchanged and reads still fail
// closed. A touch already ledgered by an inner door
// keeps its one line and gains no second. Validation
// errors (actor / spec / chat / code-root / queue-full
// refusals) are not store failures and ledger nothing.
// An absent store still reads empty with no line and
// creates nothing, and torn row payloads still parse
// forgiving - only the store touch is guarded.
export type CodingStorePhase = "read" | "write";

export function codingStoreFailureSummary(phase: CodingStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Coding store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a coding-store-failed line carries (census sprint
 * 2026-11-17): recordCodingStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function codingStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordCodingStoreFailure(root: string, phase: CodingStorePhase, error: unknown): void {
  const reason = codingStoreFailureReason(error);
  recordActivity(root, "sam", "coding-store-failed", codingStoreFailureSummary(phase, reason));
}

// Coding task failures carry their cause (gap found
// 2026-11-16, hourly run 16:04 EST): the drain's turn catch
// took e.message alone over a real chat turn, so a task
// dying on transport would read the bare undici wrapper
// "fetch failed" in all three records the failure feeds -
// the stored result, the coding-failed activity line, and
// the closing summary posted into the task's chat (which
// carries the stored result). The reason now composes
// through errorReason (the 04:04 bridge seam): the cause
// chain is walked bounded and deduped, errno-style codes
// are appended, and bot-token segments are redacted, so a
// task dying on a DNS failure names the lookup in all
// three records in the same shape. Causeless errors read
// byte-identically, a non-Error throw keeps the existing
// "Coding run failed" fallback, and the failure reason
// itself carries no spec text (the records keep carrying
// the task's title exactly as before).
export function codingFailureReason(error: unknown): string {
  return error instanceof Error ? errorReason(error) : "Coding run failed";
}

export function codingFailedSummary(title: string, error: unknown): string {
  return "Coding task failed: " + title + " - " + codingFailureReason(error).slice(0, 120);
}

// The ONE writers for the other lifecycle lines, so the
// scorecard's parsers below can never drift from the seams
// they count. Each shape is byte-identical to what its seam
// wrote inline before these writers existed: the queued and
// started lines (the task's title), the died-mid-run line,
// the two done shapes (verified, with the file and iteration
// counts; and closed-with-no-changes), the blocked lines
// (a fixed parenthetical reason plus the title), and the
// review line (the verdict token, the title, and the
// optional blocker text). The failed line already rides
// codingFailedSummary above.
export function codingQueuedLedgerSummary(title: string): string {
  return "Queued coding task: " + title;
}
export function codingStartedLedgerSummary(title: string): string {
  return "Coding task started: " + title;
}
export function codingDiedLedgerSummary(title: string): string {
  return "Coding task died mid-run: " + title;
}
export function codingDoneVerifiedLedgerSummary(title: string, files: number, iterations: number): string {
  return "Coding task done and verified: " + title + " (" + files + " file(s), " + iterations + " iteration(s))";
}
export function codingDoneNoChangesLedgerSummary(title: string): string {
  return "Coding task closed with no changes: " + title;
}
export function codingBlockedLedgerSummary(reason: string, title: string): string {
  return "Coding task blocked (" + reason + "): " + title;
}
export function codingReviewLedgerSummary(verdict: string, title: string, blockers: string): string {
  return "Self-review " + verdict + " for coding task: " + title + (blockers ? " - " + blockers.slice(0, 160) : "");
}

// The coding-task scorecard (2026-11-19, the measured-proof
// series; the branch stage folded in 2026-11-20, the commit
// stage in 2026-11-22): the C3
// coding loop ledgers its whole lifecycle
// across eight activity kinds - queued, started, branched,
// committed, done, blocked, failed, reviewed - carrying the task's title (the
// head of its spec) on every line and, on the failed and
// review lines, free text (the failure reason, the
// reviewer's blocker findings). No daily surface ever
// counted them, so coding going silent, a rising blocked
// share, or tasks dying mid-run was invisible in aggregate.
// The text folds counts only: per-stage counts, the done
// split (verified vs no-changes) with the summed verified
// files and iterations, blocked counts per fixed reason
// bucket, review counts per verdict bucket, the summed
// committed files, and the
// distinct-task count as a NUMBER only (counted from the
// queued lines' titles, the one line each task writes
// exactly once). A summary matching no fixed shape for its
// kind counts under that kind and contributes nothing else,
// and no stamp, actor, title, reason, finding, or verbatim
// summary is ever printed - a task's title is its spec's
// head, and neither it, a failure's detail, nor a reviewer's
// findings belong in a trending surface. The verdict is
// attention when any task failed, any task blocked, or any
// line is unparseable, else clear. No stamp and no actor
// enters the text, so a quiet day is byte-identical and
// P3-silent, and a blocked or failed task, a malformed line,
// or a mix shift is the news. A pure read: it creates
// nothing, spends no model call, and queues or drains
// nothing - the ledger and the loop seams are untouched, and
// running coding work stays the loop's job.
export type CodingSummaryParse =
  | { stage: "queued" | "started"; title: string }
  | { stage: "branch"; branch: string }
  | { stage: "commit"; branch: string; files: number; iteration: number }
  | { stage: "done"; title: string; outcome: "verified" | "no-changes"; files: number; iterations: number }
  | { stage: "blocked"; title: string; bucket: "git" | "review-block" | "review-unavailable" | "uncommitted" | "state" | "other" }
  | { stage: "failed"; title: string }
  | { stage: "review"; title: string; verdict: "pass" | "block" | "other" }
  | null;
export function parseCodingSummary(kind: string, summary: string): CodingSummaryParse {
  if (kind === "coding-queued") {
    const m = /^Queued coding task: (.+)$/.exec(summary);
    return m ? { stage: "queued", title: m[1] } : null;
  }
  if (kind === "coding-started") {
    const m = /^Coding task started: (.+)$/.exec(summary);
    return m ? { stage: "started", title: m[1] } : null;
  }
  if (kind === "coding-branch") {
    const m = /^Coding branch (\S+) ready at ([0-9a-f]{7,40})$/.exec(summary);
    return m ? { stage: "branch", branch: m[1] } : null;
  }
  if (kind === "coding-commit") {
    const m = /^Committed (.+) on (\S+) \(([0-9a-f]{12}), iteration (\d+)\)$/.exec(summary);
    return m ? { stage: "commit", branch: m[2], files: m[1].split(", ").length, iteration: Number(m[4]) } : null;
  }
  if (kind === "coding-done") {
    const v = /^Coding task done and verified: (.+) \((\d+) file\(s\), (\d+) iteration\(s\)\)$/.exec(summary);
    if (v) return { stage: "done", title: v[1], outcome: "verified", files: Number(v[2]), iterations: Number(v[3]) };
    const n = /^Coding task closed with no changes: (.+)$/.exec(summary);
    return n ? { stage: "done", title: n[1], outcome: "no-changes", files: 0, iterations: 0 } : null;
  }
  if (kind === "coding-blocked") {
    const m = /^Coding task blocked \(([^)]+)\): (.+)$/.exec(summary);
    if (!m) return null;
    const bucket = m[1] === "git discipline" ? "git"
      : m[1] === "review BLOCK" ? "review-block"
      : m[1] === "self-review unavailable" ? "review-unavailable"
      : m[1] === "uncommitted writes" ? "uncommitted"
      : ["clean", "unverified", "verified", "failed"].includes(m[1]) ? "state"
      : "other";
    return { stage: "blocked", title: m[2], bucket };
  }
  if (kind === "coding-failed") {
    const d = /^Coding task died mid-run: (.+)$/.exec(summary);
    if (d) return { stage: "failed", title: d[1] };
    const f = /^Coding task failed: (.+) - .+$/.exec(summary);
    return f ? { stage: "failed", title: f[1] } : null;
  }
  if (kind === "coding-review") {
    const m = /^Self-review (\S+) for coding task: (.+)$/.exec(summary);
    if (!m) return null;
    const verdict = m[1] === "PASS" ? "pass" : m[1] === "BLOCK" ? "block" : "other";
    return { stage: "review", title: m[2], verdict };
  }
  return null;
}
export function codingScorecardText(root: string): string {
  const stages: [string, string][] = [
    ["coding-queued", "Queued"],
    ["coding-started", "Started"],
    ["coding-branch", "Branched"],
    ["coding-commit", "Committed"],
    ["coding-done", "Done"],
    ["coding-blocked", "Blocked"],
    ["coding-failed", "Failed"],
    ["coding-review", "Reviewed"],
  ];
  const tasks = new Set<string>();
  const branches = new Set<string>();
  let failed = 0;
  let blocked = 0;
  let unparseable = 0;
  let doneVerified = 0;
  let doneNoChanges = 0;
  let verifiedFiles = 0;
  let verifiedIterations = 0;
  let committedFiles = 0;
  const blockedBuckets: Record<string, number> = { git: 0, "review-block": 0, "review-unavailable": 0, uncommitted: 0, state: 0, other: 0 };
  const reviewBuckets: Record<string, number> = { pass: 0, block: 0, other: 0 };
  const counts: string[] = [];
  for (const [kind, label] of stages) {
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind });
    for (const line of lines) {
      const parsed = parseCodingSummary(kind, line.summary);
      if (!parsed) { unparseable += 1; continue; }
      if (parsed.stage === "queued") tasks.add(parsed.title);
      if (parsed.stage === "branch") branches.add(parsed.branch);
      if (parsed.stage === "commit") { branches.add(parsed.branch); committedFiles += parsed.files; }
      if (parsed.stage === "done" && parsed.outcome === "verified") { doneVerified += 1; verifiedFiles += parsed.files; verifiedIterations += parsed.iterations; }
      if (parsed.stage === "done" && parsed.outcome === "no-changes") doneNoChanges += 1;
      if (parsed.stage === "blocked") blockedBuckets[parsed.bucket] += 1;
      if (parsed.stage === "review") reviewBuckets[parsed.verdict] += 1;
    }
    if (kind === "coding-failed") failed = lines.length;
    if (kind === "coding-blocked") blocked = lines.length;
    counts.push(label + ": " + String(lines.length));
  }
  const out: string[] = [];
  out.push("Coding tasks: " + (failed > 0 || blocked > 0 || unparseable > 0 ? "attention" : "clear"));
  out.push(...counts);
  out.push("Done verified: " + String(doneVerified));
  out.push("Done no changes: " + String(doneNoChanges));
  out.push("Verified files: " + String(verifiedFiles));
  out.push("Verified iterations: " + String(verifiedIterations));
  out.push("Committed files: " + String(committedFiles));
  out.push("Blocked git: " + String(blockedBuckets.git));
  out.push("Blocked review block: " + String(blockedBuckets["review-block"]));
  out.push("Blocked review unavailable: " + String(blockedBuckets["review-unavailable"]));
  out.push("Blocked uncommitted: " + String(blockedBuckets.uncommitted));
  out.push("Blocked state: " + String(blockedBuckets.state));
  out.push("Blocked other: " + String(blockedBuckets.other));
  out.push("Reviews pass: " + String(reviewBuckets.pass));
  out.push("Reviews block: " + String(reviewBuckets.block));
  out.push("Reviews other: " + String(reviewBuckets.other));
  out.push("Distinct tasks: " + String(tasks.size));
  out.push("Distinct branches: " + String(branches.size));
  out.push("Note: counts only, cumulative over the activity ledger - the scorecard never queues or drains a task, never prints a title, a reason, a finding, a path, a branch, or a head; a blocked or failed task, a malformed line, or a mix shift is the news");
  return out.join("\n");
}

function tagCodingStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { codingStoreLedgered?: boolean }).codingStoreLedgered = true;
  }
}

export function isCodingStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { codingStoreLedgered?: boolean }).codingStoreLedgered === true;
}

const CODING_STORE_VALIDATION = [/^Invalid actor$/, /^Invalid coding spec$/, /^A chat is required$/, /^No code root is designated/, /^Coding queue is full$/];

function isCodingStoreValidation(error: unknown): boolean {
  return error instanceof Error && CODING_STORE_VALIDATION.some(re => re.test(error.message));
}

function failCodingStore(root: string, phase: CodingStorePhase, error: unknown): never {
  if (!isCodingStoreLedgered(error) && !isCodingStoreValidation(error)) recordCodingStoreFailure(root, phase, error);
  if (!isCodingStoreValidation(error)) tagCodingStoreLedgered(error);
  throw error;
}

function openCodingGuarded(root: string, phase: CodingStorePhase): Database.Database {
  try { return openCodingStore(root); }
  catch (error) { failCodingStore(root, phase, error); }
}
// State convergence (UNIFICATION item 4, sixth store): the coding
// queue is SQLite (.sam/coding.db, the actions/jobs/background
// pattern), one row per task holding the task's full JSON, rowid
// order = the old file order. The old coding.json was rewritten
// whole on every queue and on every drain transition (the
// stale-recovery pass, the running mark, the git-state save, a
// save per iteration, a further save per iteration when the C4
// commit lands, and the close - roughly ten whole-file rewrites
// for one task), and three processes write this store (the
// dashboard/chat process queues through sam_coding_task, the
// heartbeat tick drains, the CLI queues and drains on demand),
// so two writers holding the same snapshot silently lost the
// second one's record: a queued task could vanish under a tick's
// transition save, and a finished task's done mark could revert
// to queued and run twice - with real code writes and git
// commits the second time. Here each mutation is a single-row
// INSERT or UPDATE, and connections carry a busy_timeout (the F1
// cross-process lock seam) so a writer waits out a peer's
// transaction instead of dying on "database is locked". First
// open imports a legacy coding.json in file order and renames it
// coding.json.migrated - imported, never deleted; a malformed
// file imports nothing and is left in place. A pure read on an
// install with neither file creates nothing, so read-only audits
// stay read-only. The P9 backup snapshots every .sam/*.db
// generically, so the migrated store is carried with no backup
// change.
function openCodingStore(root: string): Database.Database {
  mkdirSync(join(resolve(root), ".sam"), { recursive: true });
  const db = openDatabase(codingDbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS coding_tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  migrateLegacyCoding(db, root);
  return db;
}
function migrateLegacyCoding(db: Database.Database, root: string): void {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM coding_tasks").get() as { n: number };
  if (n > 0) return;
  const file = codingFile(root);
  if (!existsSync(file)) return;
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (!Array.isArray(data)) return;
  const insert = db.prepare("INSERT OR IGNORE INTO coding_tasks (id, data) VALUES (?, ?)");
  const importAll = db.transaction((rows: unknown[]) => {
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const task = raw as Partial<CodingTask>;
      if (typeof task.id !== "string" || !task.id) continue;
      insert.run(task.id, JSON.stringify(task));
    }
  });
  importAll(data);
  renameSync(file, file + ".migrated");
}
function rowToTask(data: string): CodingTask | null {
  try { const value: unknown = JSON.parse(data); return value && typeof value === "object" ? value as CodingTask : null; }
  catch { return null; }
}
/** The coding task iteration grade (gap found 2026-12-05,
 *  hourly run 19:04 EST): rowToTask casts each stored row
 *  straight to CodingTask, so iterations and maxIterations
 *  rode the fold ungraded while the drain loop bounds
 *  itself on maxIterations raw and the close summary and
 *  codingPrompt print both raw - a stored maxIterations
 *  of "abc", -100, or missing read back raw and the drain
 *  bound ran ZERO iterations (a queued task would never
 *  progress and never error), and a stored iterations of
 *  "abc", -5, or 2.5 printed as the task's record.
 *  queueCodingTask writes both by construction
 *  (iterations 0; maxIterations clamped 1 to 5 at queue),
 *  so a non-non-negative-integer exists only from a
 *  pre-grade record or a hand edit of the registry. The
 *  grade is shape only, never the value, and never a
 *  plausibility ruling: any non-negative integer passes,
 *  however large. Iterations grades first, then
 *  maxIterations. The readers run the grade OUTSIDE the
 *  store-touch try (the subagent budget precedent: a
 *  shape failure is not a store failure and ledgers no
 *  coding-store-failed line). Per-record isolation is
 *  impossible by the fold's own logic: codingSummary
 *  counts by status over the whole list and the drain
 *  works the whole queue, so a skipped record would
 *  silently drop a task from both. */
export function assertCodingTaskIterations(record: CodingTask): void {
  if (typeof record.iterations !== "number" || !Number.isSafeInteger(record.iterations) || record.iterations < 0) throw Error("Coding task iterations is not a non-negative integer");
  if (typeof record.maxIterations !== "number" || !Number.isSafeInteger(record.maxIterations) || record.maxIterations < 0) throw Error("Coding task maxIterations is not a non-negative integer");
}
/** The coding task status grade (gap found 2026-12-06,
 *  hourly run 03:04 EST): rowToTask casts each stored row
 *  straight to CodingTask, so status rode the fold
 *  ungraded while status IS the store's classification -
 *  the drain works only exactly "queued" tasks, stale
 *  recovery fails only exactly "running" tasks,
 *  queueCodingTask's MAX_OPEN bound counts only exactly
 *  "queued" / "running", and codingSummary counts by
 *  exact match. Proven against the built dist beside one
 *  clean queued task: a stored status of "QUEUED", 42,
 *  and "pending" read back raw, the folded "QUEUED" task
 *  was invisible to the drain (a handed-off task waiting
 *  forever with no error and no ledger line), a stored
 *  "RUNNING" task with a long-stale startedAt was
 *  invisible to stale recovery, and the open count read
 *  1 of the 3 stored open tasks, so the queue cap failed
 *  open by the folded count. queueCodingTask,
 *  updateCodingTask, and the drain write every status by
 *  construction, so a status outside the vocabulary
 *  exists only from a pre-grade record or a hand edit of
 *  the registry. The grade is shape only, never the
 *  value: exactly queued / running / done / blocked /
 *  failed pass. The readers run the grade OUTSIDE the
 *  store-touch try, beside the iterations grade (a shape
 *  failure is not a store failure and ledgers no
 *  coding-store-failed line). Status grades before the
 *  iteration counts: classification first, then the
 *  numbers it classifies. Per-record isolation is
 *  impossible by the fold's own logic: listCodingTasks
 *  folds the whole registry into codingSummary's counts,
 *  the MAX_OPEN count, and the drain, so a skipped record
 *  would silently drop a task from all of them. */
const CODING_TASK_STATUSES: readonly CodingStatus[] = ["queued", "running", "done", "blocked", "failed"];
export function assertCodingTaskStatus(record: CodingTask): void {
  if (typeof record.status !== "string" || !(CODING_TASK_STATUSES as readonly string[]).includes(record.status)) throw Error("Coding task status is not a known coding status");
}
export function listCodingTasks(root: string): CodingTask[] {
  if (!existsSync(codingDbFile(root)) && !existsSync(codingFile(root))) return [];
  const db = openCodingGuarded(root, "read");
  let items: CodingTask[] = [];
  try {
    const rows = db.prepare("SELECT data FROM coding_tasks ORDER BY rowid").all() as Array<{ data: string }>;
    for (const row of rows) { const task = rowToTask(row.data); if (task) items.push(task); }
  } catch (error) { failCodingStore(root, "read", error); }
  finally { db.close(); }
  for (const item of items) { assertCodingTaskStatus(item); assertCodingTaskIterations(item); }
  return items;
}
/** The coding list --chat filter door's names over
 *  the chat registry's ONE source (chatCodingListBlocker
 *  in chats.ts): codingListChatBlocker reads whether a
 *  GIVEN --chat can be named at all, and
 *  findCodingTasksForList resolves it FIRST through
 *  findChatForCodingList and filters only by the
 *  resolved canonical id; no --chat lists every task,
 *  unchanged. The resolution runs BEFORE
 *  listCodingTasks on purpose: a refused list reads
 *  no task and creates no coding store (that read on
 *  a storeless install creates nothing, and the gate
 *  keeps it that way). listCodingTasks keeps its
 *  permissive contract for internal callers (the
 *  drain, codingSummary, the push door's registry
 *  read, and the self-work loop name their chat by
 *  construction or not at all). */
export function codingListChatBlocker(root: string, chat: string): string | null {
  return chatCodingListBlocker(root, chat);
}
export function findCodingTasksForList(root: string, opts: { chat?: string } = {}): CodingTask[] {
  const chatId = opts.chat !== undefined ? findChatForCodingList(root, opts.chat).id : undefined;
  const items = listCodingTasks(root);
  return chatId === undefined ? items : items.filter(t => t.chatId === chatId);
}
export function getCodingTask(root: string, id: string): CodingTask | null {
  if (!existsSync(codingDbFile(root)) && !existsSync(codingFile(root))) return null;
  const db = openCodingGuarded(root, "read");
  let item: CodingTask | null = null;
  try {
    const row = db.prepare("SELECT data FROM coding_tasks WHERE id = ?").get(id) as { data: string } | undefined;
    item = row ? rowToTask(row.data) : null;
  } catch (error) { failCodingStore(root, "read", error); }
  finally { db.close(); }
  if (item) { assertCodingTaskStatus(item); assertCodingTaskIterations(item); }
  return item;
}
function normalizeCodingTaskId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function describeCodingTask(t: Pick<CodingTask, "id" | "actor" | "status">): string {
  return t.id + " (actor \"" + t.actor + "\", status \"" + t.status + "\")";
}

/** The coding gate for the coding push door
 *  (refusal-class sweep, 2026-11-29): CLI `coding push
 *  <task-id>` rode listCodingTasks().find with a raw id in
 *  the CLI door itself, so an unknown id - or a real task id
 *  typed folded (upper-case, or without its hyphens) - died
 *  on the bare "Unknown coding task: <id>", naming no
 *  registry and offering no fold correction, at the door
 *  the owner uses to propose pushing a finished task's
 *  sam/<task> branch (the proposal itself rides the ONE
 *  gate; this door is where a mistyped id silently loses
 *  the branch it meant). codingPushBlocker is the ONE
 *  source over the coding task registry for this door (the
 *  blocker takes the registry list, the
 *  approvalInspectBlocker shape for function stores): an
 *  exact id in ANY state reads no blocker - resolution is
 *  not a state judgment, and the door's own branch and
 *  pending-writes checks stay the ONE source for whether a
 *  resolved task can be proposed; anything else refuses
 *  with the value echoed and the coding tasks named as the
 *  registry, each described ONLY by id, actor, and status
 *  via describeCodingTask - a task's title, spec, and
 *  result never enter a refusal - plus a fold correction
 *  when exactly one task id matches folded for case and
 *  separators via normalizeCodingTaskId.
 *  findCodingTaskForPush resolves through the blocker
 *  before anything is proposed. listCodingTasks /
 *  getCodingTask keep their contracts for internal callers
 *  (the drain, the dashboard, and the self-work loop ride
 *  them) - the seam stays as it is by design. */
export function codingPushBlocker(tasks: readonly Pick<CodingTask, "id" | "actor" | "status">[], value: unknown): string | null {
  if (typeof value === "string" && tasks.some(t => t.id === value)) return null;
  const registry = tasks.length ? tasks.map(describeCodingTask).join(", ") : "none";
  const target = typeof value === "string" ? normalizeCodingTaskId(value) : "";
  const matches = target ? tasks.filter(t => normalizeCodingTaskId(t.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown coding task \"" + String(value) + "\". Coding tasks: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}

export function findCodingTaskForPush(root: string, id: string): CodingTask {
  const found = getCodingTask(root, id);
  if (found) return found;
  throw new Error(codingPushBlocker(listCodingTasks(root), id) ?? "Unknown coding task \"" + id + "\"");
}

function insertCodingTask(root: string, item: CodingTask): void {
  const db = openCodingGuarded(root, "write");
  try { db.prepare("INSERT INTO coding_tasks (id, data) VALUES (?, ?)").run(item.id, JSON.stringify(item)); }
  catch (error) { failCodingStore(root, "write", error); }
  finally { db.close(); }
}
function updateCodingTaskRow(root: string, item: CodingTask): void {
  const db = openCodingGuarded(root, "write");
  try { db.prepare("UPDATE coding_tasks SET data = ? WHERE id = ?").run(JSON.stringify(item), item.id); }
  catch (error) { failCodingStore(root, "write", error); }
  finally { db.close(); }
}
// The store's update door (the updateBackgroundTask precedent):
// patch one task by id through the store's own shape. Returns the
// updated task, or null when no such task exists - and a miss on
// an install with no store at all creates nothing.
export function updateCodingTask(root: string, id: string, patch: Partial<CodingTask>): CodingTask | null {
  if (!existsSync(codingDbFile(root)) && !existsSync(codingFile(root))) return null;
  const current = getCodingTask(root, id);
  if (!current) return null;
  const next: CodingTask = { ...current, ...patch, id: current.id };
  updateCodingTaskRow(root, next);
  return next;
}

export function codingSummary(root: string): { root: string | null; queued: number; running: number; done: number; blocked: number; failed: number; recent: CodingTask[] } {
  const items = listCodingTasks(root);
  const count = (s: CodingStatus) => items.filter(t => t.status === s).length;
  return { root: codeRoot(root), queued: count("queued"), running: count("running"), done: count("done"), blocked: count("blocked"), failed: count("failed"), recent: items.slice(-10) };
}

function normalizeCodingProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
/** The ONE source for why a coding task cannot be queued
 *  for this actor profile: the name is not in the profile registry
 *  ("sam", the implicit core profile, plus every registered
 *  agent), so a task bound to it would be accounted to no one -
 *  the record sits in the queue under an actor that is no
 *  profile, its ledger line carries that same phantom actor,
 *  and the drain runs its turns under a profile that resolves
 *  no registered profile. The terminal queue door (CLI
 *  `coding queue --actor`) rides this source and refuses
 *  before queuing anything. When exactly one valid profile
 *  matches the bad name folded for case and separators, the
 *  refusal names it ("Second Shift" -> "second-shift"). Null
 *  means the profile can be named. queueCodingTask itself
 *  stays permissive by design: a profile removed after a task
 *  names it leaves the record with its stored actor, the
 *  sam_coding_task chat tool names its actor by construction
 *  (the speaking chat's own profile), and the self-work bridge
 *  queues under "sam" by construction, so queueCodingTask is
 *  NOT gated. */
export function codingProfileBlocker(root: string, profile: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(profile)) return null;
  const target = normalizeCodingProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeCodingProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in coding detail. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

export function queueCodingTask(root: string, input: { actor: string; chatId: string; spec: string; maxIterations?: number }): CodingTask {
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(input.actor) && input.actor !== "sam") throw new Error("Invalid actor");
  const spec = (input.spec ?? "").trim();
  if (!spec || spec.length > 4000) throw new Error("Invalid coding spec");
  if (!input.chatId) throw new Error("A chat is required");
  if (!codeRoot(root)) throw new Error("No code root is designated on this install, so there is nowhere for a coding task to work. The operator designates one with: sam code set-root <path>.");
  // The drain refuses a git code root whose tree is dirty (or has
  // no commits yet) at task start, deterministically - so queueing
  // into that state mints a task whose only possible outcome is
  // the identical block. Read the precondition here, before
  // creating anything (the self-work gate's lesson, applied to
  // every queue door): the refusal is the probe's own text, the
  // ONE source the drain's block reason also rides. A non-git
  // root reads no blocker and queues exactly as before.
  const gitBlocker = codeRootGitBlocker(root);
  if (gitBlocker) throw new Error(gitBlocker);
  const db = new ChatStore(root);
  try { db.messages(input.chatId); } finally { db.close(); }
  const items = listCodingTasks(root);
  if (items.filter(t => t.status === "queued" || t.status === "running").length >= MAX_OPEN) throw new Error("Coding queue is full");
  const maxIterations = Math.max(1, Math.min(MAX_ITERATIONS_CAP, Math.floor(input.maxIterations ?? DEFAULT_MAX_ITERATIONS) || DEFAULT_MAX_ITERATIONS));
  const item: CodingTask = {
    id: randomUUID(), actor: input.actor, chatId: input.chatId, spec,
    title: spec.slice(0, 120), status: "queued", iterations: 0, maxIterations,
    createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
    result: null, verification: null, changes: [], review: null, git: null,
  };
  insertCodingTask(root, item);
  recordActivity(root, input.actor, "coding-queued", codingQueuedLedgerSummary(item.title));
  return item;
}

/** The instruction one iteration runs under. Iteration 1 plans and
 *  makes the first pass; later iterations are continuations that
 *  carry the ledger's verdict - the failure is the input, named
 *  exactly, never a vague "try again". */
export function codingPrompt(task: CodingTask, iteration: number, verdict: { state: string; pending: string[]; note?: string } | null): string {
  const head = iteration === 1
    ? "You are running a coding task in the background (iteration 1 of " + task.maxIterations + "). Work in the designated code root with your sam_code tool."
    : "You are continuing a coding task in the background (iteration " + iteration + " of " + task.maxIterations + "). The previous iteration did not close the work: the verification ledger reads \"" + (verdict?.state ?? "unverified") + "\"" + (verdict?.pending.length ? " with unverified changes in: " + verdict.pending.join(", ") : "") + (verdict?.note ? ". " + verdict.note : "") + ". A failed or missing verification - or a blocking review - is data, not a stop: read the failing build/test output or the reviewer's findings, fix the cause in the code root with sam_code, and run build and test again.";
  return head + "\n\nTask: " + task.spec + "\n\nHow to work: plan briefly, then make the change with sam_code write/edit. After writing, run the code root's build and test commands (sam_code action run, commands build and test). If either fails, read the output, fix the code, and run them again inside this same turn when you can. The work only counts as done when a fresh build and a fresh test both pass after your last change - never claim done over unverified writes. Verified work is then reviewed by a fresh-context reviewer who sees only the task, your diff, and the fleet Pattern Catalog (never this conversation): a block sends the work back with its findings, so write changes you could defend to a skeptical reviewer who was not here. You do not run git yourself: when the code root is a git repository, the loop works on a sam/<task> branch made for this task and commits your writes locally after each iteration. Never push or open pull requests - pushing the task branch is an owner-approved proposal, and your chat git commands (git-status, git-diff, git-log) stay read-only.";
}

function postToChat(root: string, chatId: string, text: string): void {
  try { const db = new ChatStore(root); try { db.add(chatId, "assistant", text); } finally { db.close(); } } catch { /* chat gone; the task record and ledger stand */ }
}

/** The closing summary: outcome first, then the evidence - the
 *  iteration count, the ledger's verdict, and every write this
 *  task made with its diff read back from the C1 ledger. */
export function codingSummaryText(task: CodingTask, writes: CodeWriteRecord[]): string {
  const outcome = task.status === "done"
    ? (task.changes.length ? "Coding task done: " + task.title : "Coding task closed with no changes: " + task.title)
    : task.status === "blocked"
      ? "Coding task blocked (not done): " + task.title
      : "Coding task failed: " + task.title;
  const lines = [outcome, "Iterations: " + task.iterations + " of " + task.maxIterations + ". Verification: " + (task.verification ?? "unknown") + "."];
  if (task.git?.mode === "branch") {
    lines.push("Git: branch " + task.git.branch + ", " + task.git.commits.length + " local commit(s)" + (task.git.commits.length ? " (" + task.git.commits.map(c => c.sha.slice(0, 8)).join(", ") + ")" : "") + " - not pushed; pushing the branch is an owner-approved git-push proposal." + (task.git.pending.length ? " Not yet committed: " + task.git.pending.join(", ") + "." : ""));
  } else if (task.git?.mode === "none") {
    lines.push("Git: the code root is not a git repository, so this work has no branch or commits.");
  } else if (task.git?.mode === "refused") {
    lines.push("Git: refused - " + (task.git.error ?? "the loop would not touch the code root's git state"));
  }
  if (task.review) lines.push("Self-review: " + task.review + ".");
  if (task.result) lines.push(task.result);
  if (writes.length) {
    lines.push("Changes (" + writes.length + "):");
    let budget = SUMMARY_DIFF_BUDGET;
    for (const w of writes) {
      const head = "- " + w.path + " (" + (w.created ? "created, " : "") + "+" + w.addedLines + "/-" + w.removedLines + ")";
      if (budget <= 0) { lines.push(head + " (diff omitted - read it back with: sam code writes)"); continue; }
      const diff = w.diff.slice(0, budget);
      budget -= diff.length;
      lines.push(head + "\n" + diff);
    }
  } else if (task.changes.length) {
    lines.push("Changes: " + task.changes.map(c => c.path).join(", "));
  }
  return lines.join("\n").slice(0, 12_000);
}

const draining = new Set<string>();
export interface CodingDrainDeps {
  runTurn: (chatId: string, content: string) => Promise<string>;
  maxPerDrain?: number;
  /** C5 self-review: the goldfish pass over a verified task's diff.
   *  The production drains always wire it (defaultCodingReviewer,
   *  or a refusing stub when no model is configured); a drain
   *  without it closes on verification alone, and the task's
   *  review field stays null saying so. */
  review?: (task: CodingTask) => Promise<GoldfishRecord>;
}

export async function drainCodingTasks(root: string, deps: CodingDrainDeps): Promise<{ ran: string[]; blocked: string[]; failed: string[]; recovered: string[] }> {
  const key = resolve(root);
  if (draining.has(key)) return { ran: [], blocked: [], failed: [], recovered: [] };
  draining.add(key);
  const ran: string[] = []; const blocked: string[] = []; const failed: string[] = []; const recovered: string[] = [];
  try {
    // Recover first, on the background pattern: a task still marked
    // running long past any plausible loop means its runner died.
    const now = Date.now();
    for (const t of listCodingTasks(root)) {
      if (t.status === "running" && t.startedAt && now - Date.parse(t.startedAt) > STALE_RUNNING_MS) {
        updateCodingTask(root, t.id, { status: "failed", finishedAt: new Date().toISOString(), result: "Runner stopped mid-task; marked failed by the next drain." });
        recovered.push(t.id);
        recordActivity(root, t.actor, "coding-failed", codingDiedLedgerSummary(t.title));
      }
    }
    const limit = deps.maxPerDrain ?? 2;
    const queued = listCodingTasks(root).filter(t => t.status === "queued").slice(0, limit);
    for (const task of queued) {
      const found = getCodingTask(root, task.id);
      if (!found || found.status !== "queued") continue;
      const current = updateCodingTask(root, task.id, { status: "running", startedAt: new Date().toISOString() }) ?? found;
      recordActivity(root, current.actor, "coding-started", codingStartedLedgerSummary(current.title));
      // C4 git discipline: the task's branch is prepared before the
      // first turn. A refusal (a dirty tree, an unborn HEAD) closes
      // the task blocked without running a turn - SAM never sweeps
      // the owner's uncommitted work into its branch.
      let gitState: CodingGitState | null = null;
      try { gitState = prepareTaskBranch(root, current); }
      catch (e) { gitState = { mode: "refused", branch: null, baseSha: null, commits: [], pending: [], error: e instanceof Error ? errorReason(e) : "Git preparation failed" }; }
      current.git = gitState;
      updateCodingTask(root, task.id, { git: gitState });
      if (gitState.mode === "refused") {
        const done = updateCodingTask(root, task.id, { status: "blocked", git: gitState, verification: verificationStatus(root).state, finishedAt: new Date().toISOString(), result: gitState.error });
        if (done) {
          postToChat(root, current.chatId, codingSummaryText(done, []));
        }
        blocked.push(task.id);
        recordActivity(root, current.actor, "coding-blocked", codingBlockedLedgerSummary("git discipline", current.title));
        continue;
      }
      const writesBefore = codeWrites(root, 100_000).length;
      const changesBefore = listChanges(root).length;
      let verdict: { state: string; pending: string[]; note?: string } | null = null;
      let lastReply = "";
      let turnFailed: string | null = null;
      let turnError: unknown = null;
      let reviewOutcome: string | null = null;
      let reviewUnavailable: string | null = null;
      try {
        for (let iteration = 1; iteration <= current.maxIterations; iteration++) {
          current.iterations = iteration;
          updateCodingTask(root, task.id, { iterations: iteration });
          const writesBeforeIter = codeWrites(root, 100_000).length;
          lastReply = await deps.runTurn(current.chatId, codingPrompt(current, iteration, verdict));
          // C4: commit this iteration's writes locally on the task
          // branch, as the loop works - exactly those paths, staged
          // by name. A commit failure is recorded on the task and
          // the pending paths stay pending; the close below will
          // not call uncommitted work done.
          if (gitState?.mode === "branch") {
            const newPaths = [...new Set(codeWrites(root, 100_000).slice(writesBeforeIter).map(w => w.path))];
            for (const p of newPaths) if (!gitState.pending.includes(p)) gitState.pending.push(p);
            if (gitState.pending.length) {
              try { commitTaskPaths(root, gitState, [...gitState.pending], iteration, current.title); gitState.error = null; }
              catch (e) { gitState.error = e instanceof Error ? errorReason(e) : "git commit failed"; }
              updateCodingTask(root, task.id, { git: gitState });
            }
          }
          const status = verificationStatus(root);
          const changesDuring = listChanges(root).length - changesBefore;
          verdict = { state: status.state, pending: status.pendingChanges.map(c => c.path) };
          if (changesDuring > 0 && status.state === "verified" && deps.review) {
            // C5: verified is necessary, not sufficient. The goldfish
            // reviews the diff in fresh context before this can close.
            try {
              const record = await deps.review(current);
              reviewOutcome = record.verdict + ": " + record.summary;
              const blockers = record.findings.filter(f => f.severity === "BLOCKER").map(f => (f.patternId ? "[" + f.patternId + "] " : "") + f.detail).join("; ");
              recordActivity(root, current.actor, "coding-review", codingReviewLedgerSummary(record.verdict, current.title, blockers));
              if (record.verdict === "PASS") break;
              verdict = { state: "verified", pending: [], note: "A fresh-context reviewer BLOCKED the verified diff: " + record.summary + (blockers ? " Blockers: " + blockers : "") + " Fix what the findings name; the next review covers the new changes." };
              continue; // a block is data: the next iteration gets the findings
            } catch (e) {
              const message = e instanceof Error ? errorReason(e) : "Self-review failed";
              // A standing BLOCK with no new changes to review is
              // still a block, not an infrastructure failure.
              if (reviewOutcome?.startsWith("BLOCK") && /No unreviewed changes/.test(message)) break;
              reviewUnavailable = message;
              break;
            }
          }
          if (changesDuring > 0 && status.state === "verified") break;
          if (changesDuring === 0 && status.state !== "failed") break; // nothing changed and nothing failed: the turn's answer stands
          // failed or unverified with changes on the table: the next
          // iteration gets the verdict as its input.
        }
      } catch (e) {
        turnError = e;
        turnFailed = codingFailureReason(e);
      }
      const fresh = getCodingTask(root, task.id);
      if (!fresh) continue;
      const writes = codeWrites(root, 100_000).slice(writesBefore);
      const changes = writes.map(w => ({ path: w.path, created: w.created, addedLines: w.addedLines, removedLines: w.removedLines }));
      const status = verificationStatus(root);
      const done: CodingTask = { ...fresh, changes, verification: status.state, review: reviewUnavailable ? "unavailable: " + reviewUnavailable.slice(0, 240) : reviewOutcome, git: gitState, finishedAt: new Date().toISOString() };
      const reviewGateOk = !deps.review || reviewOutcome?.startsWith("PASS") === true;
      const gitPending = gitState?.mode === "branch" ? gitState.pending : [];
      if (turnFailed) {
        done.status = "failed"; done.result = turnFailed.slice(0, 300);
        failed.push(task.id);
        recordActivity(root, current.actor, "coding-failed", codingFailedSummary(current.title, turnError));
      } else if (done.changes.length > 0 && status.state === "verified" && !reviewUnavailable && reviewGateOk && gitPending.length === 0) {
        done.status = "done"; done.result = lastReply.slice(0, 300);
        ran.push(task.id);
        recordActivity(root, current.actor, "coding-done", codingDoneVerifiedLedgerSummary(current.title, done.changes.length, done.iterations));
      } else if (done.changes.length === 0) {
        done.status = "done"; done.result = "No code changes were made; there was nothing to verify. " + lastReply.slice(0, 240);
        ran.push(task.id);
        recordActivity(root, current.actor, "coding-done", codingDoneNoChangesLedgerSummary(current.title));
      } else if (reviewUnavailable) {
        done.status = "blocked"; done.result = "The work verified, but the fresh-context self-review could not run (" + reviewUnavailable.slice(0, 200) + ") - unreviewed work is not done. Fix the review door (catalog, reviewer configuration, live source) and re-queue the task.";
        blocked.push(task.id);
        recordActivity(root, current.actor, "coding-blocked", codingBlockedLedgerSummary("self-review unavailable", current.title));
      } else if (deps.review && status.state === "verified" && !reviewGateOk) {
        done.status = "blocked"; done.result = "Iterations exhausted under a fresh-context review BLOCK (" + (reviewOutcome ?? "no verdict").slice(0, 240) + ") - the changes are verified but the reviewer would not pass them, so this is not done. " + lastReply.slice(0, 160);
        blocked.push(task.id);
        recordActivity(root, current.actor, "coding-blocked", codingBlockedLedgerSummary("review BLOCK", current.title));
      } else if (gitState?.mode === "branch" && gitPending.length > 0) {
        done.status = "blocked"; done.result = "The work is " + status.state + " but git discipline is incomplete: " + gitPending.length + " file(s) are not committed on " + gitState.branch + " (" + gitPending.join(", ") + ")" + (gitState.error ? " - " + gitState.error.slice(0, 200) : "") + ". Uncommitted work is not done; fix the cause and re-queue the task.";
        blocked.push(task.id);
        recordActivity(root, current.actor, "coding-blocked", codingBlockedLedgerSummary("uncommitted writes", current.title));
      } else {
        done.status = "blocked"; done.result = "Iterations exhausted with the work " + status.state + " - the changes are in the code root but are NOT verified, so this is not done. " + lastReply.slice(0, 200);
        blocked.push(task.id);
        recordActivity(root, current.actor, "coding-blocked", codingBlockedLedgerSummary(status.state, current.title));
      }
      const saved = updateCodingTask(root, task.id, { status: done.status, result: done.result, changes: done.changes, verification: done.verification, review: done.review, git: done.git, finishedAt: done.finishedAt, iterations: done.iterations }) ?? done;
      postToChat(root, current.chatId, codingSummaryText(saved, writes));
    }
    return { ran, blocked, failed, recovered };
  } finally { draining.delete(key); }
}
