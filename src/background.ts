import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { ChatStore, chatBackgroundListBlocker, findChatForBackgroundList } from "./chats.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./telegram.js";

// Legs (program P5): background work. A chat can hand off a long task - the
// turn returns immediately with a task id, and the task runs later (drained by
// each heartbeat tick, or on demand by CLI) as a real chat turn in the SAME
// chat, on the deep "background" budget tier. The result lands in the chat as
// an ordinary exchange, so the owner reads it where they asked for it; the
// queue itself lives in .sam/background.db and every transition lands in the
// activity ledger. A task whose runner died mid-run is failed by the next
// drain instead of wedging the queue forever.
export type BackgroundStatus = "queued" | "running" | "done" | "failed";
export interface BackgroundTask {
  id: string; actor: string; chatId: string; title: string; prompt: string;
  status: BackgroundStatus; createdAt: string; startedAt: string | null;
  finishedAt: string | null; result: string | null;
}
const MAX_OPEN = 20;
const STALE_RUNNING_MS = 30 * 60000;
function bgFile(root: string): string { return join(resolve(root), ".sam", "background.json"); }
function bgDbFile(root: string): string { return join(resolve(root), ".sam", "background.db"); }
// State convergence (UNIFICATION item 4, fourth store): the background
// queue is SQLite (.sam/background.db, the actions/jobs pattern), one
// row per task holding the task's full JSON, rowid order = the old file
// order. The old background.json was rewritten whole on every queue and
// on every drain transition (the stale-recovery pass, each task's
// running mark, and its done/failed mark - several whole-file rewrites
// per task per tick), and three processes write this store (the
// dashboard/chat process queues through sam_handoff_task, the heartbeat
// tick drains, the CLI drains on demand), so two writers holding the
// same snapshot silently lost the second one's record: a queued task
// could vanish under a tick's transition save, and a finished task's
// done mark could revert to queued and run twice. Here each mutation
// is a single-row INSERT or UPDATE, and connections carry a
// busy_timeout (the F1 cross-process lock seam) so a writer waits out
// a peer's transaction instead of dying on "database is locked". First
// open imports a legacy background.json in file order and renames it
// background.json.migrated - imported, never deleted; a malformed file
// imports nothing and is left in place. A pure read on an install with
// neither file creates nothing, so read-only audits stay read-only.
// The P9 backup snapshots every .sam/*.db generically, so the migrated
// store is carried with no backup change.
// Failure visibility (gap found 2026-11-15, hourly run
// 18:04 EST): the background store holds the P5 legs
// queue - each handed-off task's actor, chat, title,
// prompt, status, and result - and every touch opened
// it raw. listBackgroundTasks rides the dashboard
// status payload, the morning brief, and the
// UNIFICATION census; getBackgroundTask and the row
// writes ride the heartbeat drain's transitions,
// updateBackgroundTask, and the CLI background verbs;
// queueBackgroundTask rides the sam_handoff_task chat
// tool. A dead background.db threw into whichever catch
// wrapped the call with the seam unnamed, and no
// background-store-failed kind existed
// (background-failed is the drain's task-outcome class,
// a different seam), so the class was uncountable, and
// any reader folding a dead store as "no tasks" would
// silently empty the legs queue dressed as an idle
// install - a handed-off task's record gone while its
// chat waits for a result that can now never land. Now
// the store's touches own their failure (the coding
// precedent): a failed touch ledgers ONE
// background-store-failed line (phase read for
// listBackgroundTasks / getBackgroundTask, write for
// insertTask / updateTaskRow and every mutation door
// riding them; actor sam; the verbatim reason collapsed
// and capped; never any task record - prompts, titles,
// and results are the owner's words, not failure data),
// tags the error, and rethrows exactly, so every
// caller's handling is unchanged and reads still fail
// closed. A touch already ledgered by an inner door
// keeps its one line and gains no second. Validation
// errors (actor / prompt / chat / queue-full refusals)
// are not store failures and ledger nothing. An absent
// store still reads empty with no line and creates
// nothing, and torn row payloads still parse forgiving
// - only the store touch is guarded.
export type BackgroundStorePhase = "read" | "write";

export function backgroundStoreFailureSummary(phase: BackgroundStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Background store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a background-store-failed line carries (census sprint
 * 2026-11-17): recordBackgroundStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function backgroundStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordBackgroundStoreFailure(root: string, phase: BackgroundStorePhase, error: unknown): void {
  const reason = backgroundStoreFailureReason(error);
  recordActivity(root, "sam", "background-store-failed", backgroundStoreFailureSummary(phase, reason));
}

function tagBackgroundStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { backgroundStoreLedgered?: boolean }).backgroundStoreLedgered = true;
  }
}

export function isBackgroundStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { backgroundStoreLedgered?: boolean }).backgroundStoreLedgered === true;
}

const BACKGROUND_STORE_VALIDATION = [/^Invalid actor$/, /^Invalid background prompt$/, /^A chat is required$/, /^Background queue is full$/, /^Background task status is not a known background status$/, /^Background task id is not a valid background task id$/, /^Background task actor is not a valid background task actor$/, /^Background task chatId is not a valid background task chatId$/, /^Background task title is not a valid background task title$/, /^Background task prompt is not a valid background task prompt$/, /^Background task createdAt is not a valid timestamp$/, /^Background task startedAt is not a valid timestamp$/, /^Background task finishedAt is not a valid timestamp$/, /^Background task result is not a valid background task result$/];

function isBackgroundStoreValidation(error: unknown): boolean {
  return error instanceof Error && BACKGROUND_STORE_VALIDATION.some(re => re.test(error.message));
}

function failBackgroundStore(root: string, phase: BackgroundStorePhase, error: unknown): never {
  if (!isBackgroundStoreLedgered(error) && !isBackgroundStoreValidation(error)) recordBackgroundStoreFailure(root, phase, error);
  if (!isBackgroundStoreValidation(error)) tagBackgroundStoreLedgered(error);
  throw error;
}

function openBackgroundGuarded(root: string, phase: BackgroundStorePhase): Database.Database {
  try { return openBackgroundStore(root); }
  catch (error) { failBackgroundStore(root, phase, error); }
}
function openBackgroundStore(root: string): Database.Database {
  mkdirSync(join(resolve(root), ".sam"), { recursive: true });
  const db = openDatabase(bgDbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS background_tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  migrateLegacyBackground(db, root);
  return db;
}
function migrateLegacyBackground(db: Database.Database, root: string): void {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM background_tasks").get() as { n: number };
  if (n > 0) return;
  const file = bgFile(root);
  if (!existsSync(file)) return;
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (!Array.isArray(data)) return;
  const insert = db.prepare("INSERT OR IGNORE INTO background_tasks (id, data) VALUES (?, ?)");
  const importAll = db.transaction((rows: unknown[]) => {
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const task = raw as Partial<BackgroundTask>;
      if (typeof task.id !== "string" || !task.id) continue;
      insert.run(task.id, JSON.stringify(task));
    }
  });
  importAll(data);
  renameSync(file, file + ".migrated");
}
// Status shape grading (gap found 2026-12-05, hourly
// run 22:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored status rode
// the fold ungraded while status IS the queue's
// classification - the drain runs only "queued", stale
// recovery fails only "running", and queueBackgroundTask's
// MAX_OPEN bound counts only queued-or-running rows.
// Proven against the built dist beside one clean queued
// task: a task stored with status "QUEUED" (the folded
// form) read back raw and the drain left it untouched
// with no error and no ledger line, a handed-off task
// waiting forever for a result that can now never land;
// status stored as 42 and as "pending" read back raw
// the same way; and the open count the queue cap reads
// counted 0 of the 3 non-done stored tasks, so a queue
// of misshapen rows also understates the bound that
// keeps the queue finite. The fold now grades every
// parsed record through assertBackgroundTaskStatus: a
// stored status that is not exactly one of the four
// known statuses dies on this named plain Error (the
// shape only, never the value), and the grade rides
// this store's own validation exemption
// (BACKGROUND_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read.
// Per-record isolation is impossible by the fold's own
// logic: list folds the whole queue into the status
// payload, the queue cap, and the drain's selection,
// so a skipped record would silently drop a task from
// all three. rowToTask keeps its torn-JSON contract
// (an unparseable row still reads as no task; only a
// parsed record is graded). queueBackgroundTask and
// the drain's transitions write every status by
// construction ("queued" at insert, "running" / "done"
// / "failed" at the transitions), so a status outside
// the vocabulary exists only from a pre-grade record
// or a hand edit of background.db.
// Id shape grading (gap found 2026-12-08, hourly
// run 23:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored id rode the
// fold ungraded beside the status grade while id IS the
// task key - the store primary key, the handle
// getBackgroundTask addresses a task by, and the value
// updateTaskRow writes against (UPDATE ... WHERE id =
// item.id rides the DATA id, so a misshapen data id
// claims a key that is not the key of the row that
// holds it and its transitions silently match no row).
// Proven against the built dist beside one clean queued
// task: a task stored with id 42, "", "   ", " padded",
// "padded ", null, true, {}, [], or absent all read back
// raw through listBackgroundTasks unnamed. The fold now
// grades every parsed record through
// assertBackgroundTaskId beside
// assertBackgroundTaskStatus, in rowToTask itself (the
// position the status grade occupies in this store): a
// string that is its own trim and at least one character
// passes - the writers' only stored shape:
// queueBackgroundTask stamps a randomUUID,
// updateBackgroundTask forces the current id on every
// patch, and the legacy migration imports only a
// non-empty string id; anything else dies on this named
// plain Error (the shape only, never the value), and
// the grade rides this store's own validation exemption
// (BACKGROUND_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read.
// Per-record isolation is impossible by the fold's own
// logic, for the status grade's reason: list folds the
// whole queue into the status payload, the queue cap,
// and the drain's selection, so a skipped record would
// silently drop a task from all three. rowToTask keeps
// its torn-JSON contract (an unparseable row still reads
// as no task; only a parsed record is graded). This is
// the background registry grading series' second field,
// after status.
// Actor shape grading (gap found 2026-12-09, hourly
// run 00:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored actor rode
// the fold ungraded beside the status and id grades
// while actor IS the task's attribution -
// queueBackgroundTask ledgers its background-queued
// line under the actor, the drain runs the task's turn
// under the actor's profile, and the dashboard status
// payload and CLI background views carry it. Proven
// against the built dist beside one clean queued task:
// a task stored with actor "../escape", "Sam", "SAM",
// "", "   ", " sam", "sam ", "a b", "-bad", "9bad", 42,
// null, true, {}, [], or absent all read back raw
// through listBackgroundTasks unnamed - a handed-off
// task accounted to an actor no profile could ever
// have queued, its ledger lines and its turn running
// under a name that is not a profile name at all. The
// fold now grades every parsed record through
// assertBackgroundTaskActor beside the id and status
// grades, in rowToTask itself: a string matching
// queueBackgroundTask's own writer shape
// (/^[a-z][a-z0-9._-]{0,63}$/ - "sam", the core actor,
// matches it, so the writer's extra sam clause is
// redundant beside the grade) passes - the writers'
// only stored shape: queueBackgroundTask refuses any
// other actor before insert, updateBackgroundTask
// patches only records the graded read loaded, and
// the legacy migration imports only a non-empty string
// id; anything else dies on this named plain Error
// (the shape only, never the value), and the grade
// rides this store's own validation exemption
// (BACKGROUND_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read. A
// well-formed actor naming a removed profile keeps
// its standing read: the grade is shape, not registry
// existence (the backgroundProfileBlocker design - a
// profile removed after a task names it leaves the
// record with its stored actor). Per-record isolation
// is impossible by the fold's own logic, for the
// status grade's reason. rowToTask keeps its
// torn-JSON contract (an unparseable row still reads
// as no task; only a parsed record is graded). This
// is the background registry grading series' third
// field, after status and id.
// ChatId shape grading (gap found 2026-12-09, hourly
// run 01:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored chatId rode
// the fold ungraded beside the status, id, and actor
// grades while chatId IS the task's chat binding - the
// drain runs the task's turn in that chat, a failure
// posts back into that chat, the CLI background list
// --chat filter matches on it, and the dashboard status
// payload carries it. Proven against the built dist
// beside one clean queued task: a task stored with
// chatId "", "   ", " padded", "padded ", 42, null,
// true, {}, [], or absent all read back raw through
// listBackgroundTasks unnamed - a handed-off task bound
// to no chat at all, its result destined for a thread
// that cannot receive it. The fold now grades every
// parsed record through assertBackgroundTaskChatId
// beside the id, actor, and status grades, in rowToTask
// itself: a non-empty string that is its own trim
// passes - the writers' only stored shape:
// queueBackgroundTask refuses a falsy chatId and
// validates the chat through ChatStore.messages before
// insert (ChatStore.create stamps a randomUUID), and
// this is the door-session chatId grade's shape;
// updateBackgroundTask patches only records the graded
// read loaded, and the legacy migration imports only a
// non-empty string id; anything else dies on this named
// plain Error (the shape only, never the value), and
// the grade rides this store's own validation exemption
// (BACKGROUND_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read. A
// well-formed chatId naming a removed chat keeps its
// standing read: the grade is shape, not registry
// existence (the drain's failure post already tolerates
// a gone chat). Per-record isolation is impossible by
// the fold's own logic, for the status grade's reason.
// rowToTask keeps its torn-JSON contract (an
// unparseable row still reads as no task; only a parsed
// record is graded). This is the background registry
// grading series' fourth field, after status, id, and
// actor.
// Title shape grading (gap found 2026-12-09, hourly
// run 03:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored title rode
// the fold ungraded beside the status, id, actor, and
// chatId grades while title IS the task's human label -
// every background lifecycle ledger line carries it
// (queued / started / done / failed, through the ONE
// writers above), the history scorecard folds distinct
// titles from those lines, the failure post in the
// owner's chat names it, and the dashboard status
// payload and CLI background views carry it. Proven
// against the built dist beside one clean queued task:
// a task stored with title "", "   ", " padded", 42,
// null, true, {}, [], a 121-char string, or absent all
// read back raw through listBackgroundTasks unnamed -
// a handed-off task labeled with nothing, or with a
// label no writer could have stored, its ledger lines
// and its chat posts carrying the phantom label. The
// fold now grades every parsed record through
// assertBackgroundTaskTitle beside the id, actor,
// chatId, and status grades, in rowToTask itself,
// mirroring queueBackgroundTask's writer shape
// EXACTLY: the writer stores (input.title ?? "")
// .trim().slice(0, 120) || prompt.slice(0, 120) over a
// trimmed non-empty prompt, so a stored title is a
// string of length 1..120 with no leading whitespace,
// and no trailing whitespace UNLESS its length is
// exactly 120 - the slice can cut a trimmed source
// mid-run of spaces, and the 03:04 research proved
// against the built dist that the writer itself
// stores a 120-char title ending in a space on BOTH
// branches (explicit title and prompt fallback), so a
// grade demanding the title be its own full trim
// would false-fail real writer records; anything
// outside the exact shape dies on this named plain
// Error (the shape only, never the value), and the
// grade rides this store's own validation exemption
// (BACKGROUND_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read.
// updateBackgroundTask patches only records the graded
// read loaded, and the legacy migration imports only
// a non-empty string id. Per-record isolation is
// impossible by the fold's own logic, for the status
// grade's reason. rowToTask keeps its torn-JSON
// contract (an unparseable row still reads as no
// task; only a parsed record is graded). This is the
// background registry grading series' fifth field,
// after status, id, actor, and chatId.
// Prompt shape grading (gap found 2026-12-09, hourly
// run 04:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored prompt rode
// the fold ungraded beside the status, id, actor,
// chatId, and title grades while prompt IS the task
// itself - the drain runs the task's turn on exactly
// this text (runTurn(current.chatId, current.prompt)),
// so a misshapen prompt is not metadata, it is the
// instruction the legs execute. Proven against the
// built dist beside one clean queued task: a task
// stored with prompt "", "   ", " padded", "padded ",
// 42, null, true, {}, [], a 4001-char string, or absent
// all read back raw through listBackgroundTasks
// unnamed - a handed-off task whose executed
// instruction is empty, whitespace, a non-string, or
// longer than any writer could have stored. The fold
// now grades every parsed record through
// assertBackgroundTaskPrompt beside the five standing
// grades, in rowToTask itself, mirroring
// queueBackgroundTask's writer shape EXACTLY: the
// writer stores (input.prompt ?? "").trim() and
// refuses an empty prompt or one over 4000 chars, so
// a stored prompt is a string of length 1..4000 that
// is its own trim; anything else dies on this named
// plain Error (the shape only, never the value - the
// prompt is the owner's words), and the grade rides
// this store's own validation exemption
// (BACKGROUND_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read.
// updateBackgroundTask patches only records the graded
// read loaded, and the legacy migration imports only
// a non-empty string id. Per-record isolation is
// impossible by the fold's own logic, for the status
// grade's reason. rowToTask keeps its torn-JSON
// contract (an unparseable row still reads as no
// task; only a parsed record is graded). This is the
// background registry grading series' sixth field,
// after status, id, actor, chatId, and title.
// CreatedAt shape grading (gap found 2026-12-09, hourly
// run 05:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored createdAt rode
// the fold ungraded beside the status, id, actor,
// chatId, title, and prompt grades while createdAt IS
// the task's creation stamp - the dashboard status
// payload and CLI background views carry it, and readers
// sort and age tasks on it, so a misshapen stamp serves
// as a false creation time for a handed-off task. Proven
// against the built dist beside one clean queued task:
// a task stored with createdAt 42, "", "not-a-date",
// null, true, {}, [], "2026-13-45T99:99:99.999Z", or
// absent all read back raw through getBackgroundTask
// unnamed. The fold now grades every parsed record
// through assertBackgroundTaskCreatedAt beside the six
// standing grades, in rowToTask itself, mirroring the
// writers' only stored shape (the drafts / bindings
// createdAt precedent): queueBackgroundTask stamps a
// new Date().toISOString() at creation, so a stored
// createdAt is a string Date.parse reads to a finite
// time; anything else dies on this named plain Error
// (the shape only, never the value), and the grade rides
// this store's own validation exemption
// (BACKGROUND_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read.
// updateBackgroundTask patches only records the graded
// read loaded, and the legacy migration imports only a
// non-empty string id. Per-record isolation is
// impossible by the fold's own logic, for the status
// grade's reason. rowToTask keeps its torn-JSON
// contract (an unparseable row still reads as no task;
// only a parsed record is graded). This is the
// background registry grading series' seventh field,
// after status, id, actor, chatId, title, and prompt.
// StartedAt shape grading (gap found 2026-12-09, hourly
// run 06:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored startedAt rode
// the fold ungraded beside the status, id, actor,
// chatId, title, prompt, and createdAt grades while
// startedAt IS the task's start stamp - the drain's
// stale-running recovery computes now -
// Date.parse(startedAt) against STALE_RUNNING_MS to fail
// a task whose runner died, and the dashboard status
// payload and CLI background views carry it. Proven
// against the built dist beside one clean queued task:
// a task stored with startedAt 42, "", "not-a-date",
// true, {}, [], 123.5, "2026-13-45T99:99:99.999Z", or
// absent all read back raw through getBackgroundTask
// unnamed - a handed-off task with a false start time,
// and a running task whose NaN age can never trip stale
// recovery. The fold now grades every parsed record
// through assertBackgroundTaskStartedAt beside the
// seven standing grades, in rowToTask itself, mirroring
// the writers' only stored shapes: queueBackgroundTask
// stamps startedAt null at creation and the drain stamps
// a new Date().toISOString() when a task starts running,
// so a stored startedAt is null or a string Date.parse
// reads to a finite time; anything else dies on this
// named plain Error (the shape only, never the value),
// and the grade rides this store's own validation
// exemption (BACKGROUND_STORE_VALIDATION above): a shape
// failure is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read.
// updateBackgroundTask patches only records the graded
// read loaded, and the legacy migration imports only a
// non-empty string id. Per-record isolation is
// impossible by the fold's own logic, for the status
// grade's reason. rowToTask keeps its torn-JSON
// contract (an unparseable row still reads as no task;
// only a parsed record is graded). This is the
// background registry grading series' eighth field,
// after status, id, actor, chatId, title, prompt, and
// createdAt.
// FinishedAt shape grading (gap found 2026-12-09, hourly
// run 07:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored finishedAt rode
// the fold ungraded beside the status, id, actor,
// chatId, title, prompt, createdAt, and startedAt grades
// while finishedAt IS the task's finish stamp - the
// dashboard status payload and CLI background views carry
// it, and readers judge a done or failed task by when it
// finished. Proven against the built dist beside one
// clean queued task: a task stored with finishedAt 42,
// "", "not-a-date", true, {}, [], 123.5,
// "2026-13-45T99:99:99.999Z", or absent all read back raw
// through getBackgroundTask unnamed - a handed-off task
// with a false finish time. The fold now grades every
// parsed record through assertBackgroundTaskFinishedAt
// beside the eight standing grades, in rowToTask itself,
// mirroring the writers' only stored shapes:
// queueBackgroundTask stamps finishedAt null at creation
// and the drain stamps a new Date().toISOString() when a
// task finishes (done, failed, or stale-recovered), so a
// stored finishedAt is null or a string Date.parse reads
// to a finite time; anything else dies on this named
// plain Error (the shape only, never the value), and the
// grade rides this store's own validation exemption
// (BACKGROUND_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// background-store-failed line - the error propagates
// plainly to the caller that acts on the read.
// updateBackgroundTask patches only records the graded
// read loaded, and the legacy migration imports only a
// non-empty string id. Per-record isolation is
// impossible by the fold's own logic, for the status
// grade's reason. rowToTask keeps its torn-JSON contract
// (an unparseable row still reads as no task; only a
// parsed record is graded). This is the background
// registry grading series' ninth field, after status,
// id, actor, chatId, title, prompt, createdAt, and
// startedAt.
// Result shape grading (gap found 2026-12-09, hourly
// run 08:04 EST): rowToTask cast each stored row's JSON
// straight to BackgroundTask, so a stored result rode
// the fold ungraded beside the status, id, actor,
// chatId, title, prompt, createdAt, startedAt, and
// finishedAt grades while result IS the task's outcome
// text - the dashboard status payload and CLI background
// views carry it, and the owner reads a done or failed
// task by it. Proven against the built dist beside one
// clean queued task: a task stored with result 42, a
// 301-char string, true, {}, [], 123.5, or absent all
// read back raw through getBackgroundTask unnamed - a
// handed-off task carrying a phantom outcome. The fold
// now grades every parsed record through
// assertBackgroundTaskResult beside the nine standing
// grades, in rowToTask itself, mirroring the writers'
// only stored shapes: queueBackgroundTask stamps result
// null at creation and the drain stamps a slice(0, 300)
// (the reply on done, the failure message on failed) or
// the fixed stale-recovery string, so a stored result is
// null or a string of length 0..300 (an empty reply
// slices to an empty string; no writer trims); anything
// else dies on this named plain Error (the shape only,
// never the value), and the grade rides this store's own
// validation exemption (BACKGROUND_STORE_VALIDATION
// above): a shape failure is not a store failure and
// ledgers no background-store-failed line - the error
// propagates plainly to the caller that acts on the
// read. updateBackgroundTask patches only records the
// graded read loaded, and the legacy migration imports
// only a non-empty string id. Per-record isolation is
// impossible by the fold's own logic, for the status
// grade's reason. rowToTask keeps its torn-JSON contract
// (an unparseable row still reads as no task; only a
// parsed record is graded). This is the background
// registry grading series' tenth and last record field,
// after status, id, actor, chatId, title, prompt,
// createdAt, startedAt, and finishedAt.
export function assertBackgroundTaskResult(task: BackgroundTask): void {
  const result = (task as { result?: unknown }).result;
  if (result !== null && (typeof result !== "string" || result.length > 300)) throw Error("Background task result is not a valid background task result");
}
export function assertBackgroundTaskFinishedAt(task: BackgroundTask): void {
  const finishedAt = (task as { finishedAt?: unknown }).finishedAt;
  if (finishedAt !== null && (typeof finishedAt !== "string" || !Number.isFinite(Date.parse(finishedAt)))) throw Error("Background task finishedAt is not a valid timestamp");
}
export function assertBackgroundTaskStartedAt(task: BackgroundTask): void {
  const startedAt = (task as { startedAt?: unknown }).startedAt;
  if (startedAt !== null && (typeof startedAt !== "string" || !Number.isFinite(Date.parse(startedAt)))) throw Error("Background task startedAt is not a valid timestamp");
}
export function assertBackgroundTaskCreatedAt(task: BackgroundTask): void {
  const createdAt = (task as { createdAt?: unknown }).createdAt;
  if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) throw Error("Background task createdAt is not a valid timestamp");
}
export function assertBackgroundTaskPrompt(task: BackgroundTask): void {
  const prompt = (task as { prompt?: unknown }).prompt;
  if (typeof prompt !== "string" || prompt.length < 1 || prompt.length > 4000 || prompt !== prompt.trim()) throw Error("Background task prompt is not a valid background task prompt");
}
export function assertBackgroundTaskTitle(task: BackgroundTask): void {
  const title = (task as { title?: unknown }).title;
  if (typeof title !== "string" || title.length < 1 || title.length > 120 || title !== title.trimStart() || (title.length < 120 && title !== title.trimEnd())) throw Error("Background task title is not a valid background task title");
}
export function assertBackgroundTaskChatId(task: BackgroundTask): void {
  const chatId = (task as { chatId?: unknown }).chatId;
  if (typeof chatId !== "string" || chatId.length < 1 || chatId !== chatId.trim()) throw Error("Background task chatId is not a valid background task chatId");
}
export function assertBackgroundTaskActor(task: BackgroundTask): void {
  const actor = (task as { actor?: unknown }).actor;
  if (typeof actor !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(actor)) throw Error("Background task actor is not a valid background task actor");
}
export function assertBackgroundTaskId(task: BackgroundTask): void {
  const id = (task as { id?: unknown }).id;
  if (typeof id !== "string" || id !== id.trim() || id.length < 1) throw Error("Background task id is not a valid background task id");
}
export function assertBackgroundTaskStatus(task: BackgroundTask): void {
  if (task.status !== "queued" && task.status !== "running" && task.status !== "done" && task.status !== "failed") throw Error("Background task status is not a known background status");
}
function rowToTask(data: string): BackgroundTask | null {
  let value: unknown;
  try { value = JSON.parse(data); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const task = value as BackgroundTask;
  assertBackgroundTaskId(task);
  assertBackgroundTaskActor(task);
  assertBackgroundTaskChatId(task);
  assertBackgroundTaskTitle(task);
  assertBackgroundTaskPrompt(task);
  assertBackgroundTaskCreatedAt(task);
  assertBackgroundTaskStartedAt(task);
  assertBackgroundTaskFinishedAt(task);
  assertBackgroundTaskResult(task);
  assertBackgroundTaskStatus(task);
  return task;
}
export function listBackgroundTasks(root: string): BackgroundTask[] {
  if (!existsSync(bgDbFile(root)) && !existsSync(bgFile(root))) return [];
  const db = openBackgroundGuarded(root, "read");
  try {
    const rows = db.prepare("SELECT data FROM background_tasks ORDER BY rowid").all() as Array<{ data: string }>;
    const items: BackgroundTask[] = [];
    for (const row of rows) { const task = rowToTask(row.data); if (task) items.push(task); }
    return items;
  } catch (error) { failBackgroundStore(root, "read", error); }
  finally { db.close(); }
}
/** The background list --chat filter door's names over
 *  the chat registry's ONE source (chatBackgroundListBlocker
 *  in chats.ts): backgroundListChatBlocker reads whether a
 *  GIVEN --chat can be named at all, and
 *  findBackgroundTasksForList resolves it FIRST through
 *  findChatForBackgroundList and filters only by the
 *  resolved canonical id; no --chat lists every task,
 *  unchanged. The resolution runs BEFORE
 *  listBackgroundTasks on purpose: a refused list reads
 *  no task and creates no background store (that read on
 *  a storeless install creates nothing, and the gate
 *  keeps it that way). listBackgroundTasks keeps its
 *  permissive contract for internal callers (dashboard
 *  status, the morning brief, and the drain name their
 *  chat by construction or not at all). */
export function backgroundListChatBlocker(root: string, chat: string): string | null {
  return chatBackgroundListBlocker(root, chat);
}
export function findBackgroundTasksForList(root: string, opts: { chat?: string } = {}): BackgroundTask[] {
  const chatId = opts.chat !== undefined ? findChatForBackgroundList(root, opts.chat).id : undefined;
  const items = listBackgroundTasks(root);
  return chatId === undefined ? items : items.filter(t => t.chatId === chatId);
}
export function getBackgroundTask(root: string, id: string): BackgroundTask | null {
  if (!existsSync(bgDbFile(root)) && !existsSync(bgFile(root))) return null;
  const db = openBackgroundGuarded(root, "read");
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? rowToTask(row.data) : null;
  } catch (error) { failBackgroundStore(root, "read", error); }
  finally { db.close(); }
}
function insertTask(root: string, item: BackgroundTask): void {
  const db = openBackgroundGuarded(root, "write");
  try { db.prepare("INSERT INTO background_tasks (id, data) VALUES (?, ?)").run(item.id, JSON.stringify(item)); }
  catch (error) { failBackgroundStore(root, "write", error); }
  finally { db.close(); }
}
function updateTaskRow(root: string, item: BackgroundTask): void {
  const db = openBackgroundGuarded(root, "write");
  try { db.prepare("UPDATE background_tasks SET data = ? WHERE id = ?").run(JSON.stringify(item), item.id); }
  catch (error) { failBackgroundStore(root, "write", error); }
  finally { db.close(); }
}
// The store's update door (the updateHeartbeatJob precedent): patch one
// task by id through the store's own shape. Returns the updated task,
// or null when no such task exists - and a miss on an install with no
// store at all creates nothing.
export function updateBackgroundTask(root: string, id: string, patch: Partial<BackgroundTask>): BackgroundTask | null {
  if (!existsSync(bgDbFile(root)) && !existsSync(bgFile(root))) return null;
  const current = getBackgroundTask(root, id);
  if (!current) return null;
  const next: BackgroundTask = { ...current, ...patch, id: current.id };
  updateTaskRow(root, next);
  return next;
}
function normalizeBackgroundProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
/** The ONE source for why a background task cannot be queued
 *  for this actor profile: the name is not in the profile registry
 *  ("sam", the implicit core profile, plus every registered
 *  agent), so a task bound to it would be accounted to no one -
 *  the record sits in the queue under an actor that is no
 *  profile, its ledger line carries that same phantom actor,
 *  and the drain runs its turn under a profile that resolves
 *  no registered profile. The terminal queue door (CLI
 *  `background handoff --actor`) rides this source and refuses
 *  before queuing anything. When exactly one valid profile
 *  matches the bad name folded for case and separators, the
 *  refusal names it ("Second Shift" -> "second-shift"). Null
 *  means the profile can be named. queueBackgroundTask itself
 *  stays permissive by design: a profile removed after a task
 *  names it leaves the record with its stored actor, and the
 *  sam_handoff_task chat tool names its actor by construction
 *  (the speaking chat's own profile) and is not gated here, so
 *  queueBackgroundTask is NOT gated. */
export function backgroundProfileBlocker(root: string, profile: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(profile)) return null;
  const target = normalizeBackgroundProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeBackgroundProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in background detail. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}
export function queueBackgroundTask(root: string, input: { actor: string; chatId: string; prompt: string; title?: string }): BackgroundTask {
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(input.actor) && input.actor !== "sam") throw new Error("Invalid actor");
  const prompt = (input.prompt ?? "").trim();
  if (!prompt || prompt.length > 4000) throw new Error("Invalid background prompt");
  if (!input.chatId) throw new Error("A chat is required");
  const db = new ChatStore(root);
  try { db.messages(input.chatId); } finally { db.close(); }
  const items = listBackgroundTasks(root);
  if (items.filter(t => t.status === "queued" || t.status === "running").length >= MAX_OPEN) throw new Error("Background queue is full");
  const title = (input.title ?? "").trim().slice(0, 120) || prompt.slice(0, 120);
  const item: BackgroundTask = {
    id: randomUUID(), actor: input.actor, chatId: input.chatId, title, prompt,
    status: "queued", createdAt: new Date().toISOString(), startedAt: null, finishedAt: null, result: null,
  };
  insertTask(root, item);
  recordActivity(root, input.actor, "background-queued", backgroundQueuedLedgerSummary(title));
  return item;
}
// Background failures carry their cause (gap found
// 2026-11-16, hourly run 12:04 EST): the drain catch took
// e.message alone over a real chat turn, so a task dying on
// transport ledgered the bare undici wrapper "fetch failed"
// as its background-failed line, its stored result, AND the
// failure post in the owner's chat - the wrapper in every
// record, the cause in none. The reason now composes
// through errorReason (the 04:04 bridge seam): the cause
// chain is walked bounded and deduped, errno-style codes are
// appended, and bot-token segments are redacted, so a task
// dying on a DNS failure names the lookup in all three
// records in the same shape. Causeless errors read
// byte-identically, a non-Error throw keeps the existing
// "Background run failed" fallback, and the task's prompt
// never enters any failure record (the title only, as
// before).
export function backgroundFailureReason(error: unknown): string {
  return error instanceof Error ? errorReason(error) : "Background run failed";
}

export function backgroundFailedSummary(title: string, error: unknown): string {
  return "Background task failed: " + title + " - " + backgroundFailureReason(error).slice(0, 120);
}

// The ONE writers for the background lifecycle's activity
// lines, so the history scorecard's parsers below can never
// drift from the seams they count. The shapes are
// byte-identical to what queueBackgroundTask and
// drainBackgroundTasks wrote inline before these writers
// existed; backgroundFailedSummary above stays the
// drain-failure writer for the same reason.
export function backgroundQueuedLedgerSummary(title: string): string {
  return "Handed off background task: " + title;
}
export function backgroundStartedLedgerSummary(title: string): string {
  return "Background task started: " + title;
}
export function backgroundDoneLedgerSummary(title: string): string {
  return "Background task finished in its chat: " + title;
}
export function backgroundDiedLedgerSummary(title: string): string {
  return "Background task died mid-run: " + title;
}

// The background history scorecard (2026-11-21, the
// measured-proof series): every background lifecycle event
// has ledgered as a background-queued / background-started /
// background-done / background-failed line since the legs
// landed - until now as inline concatenation at the seams,
// with no ONE writer and no fold, so how many tasks were
// ever handed off, started, finished, or failed was
// invisible in aggregate (listBackgroundTasks reads only
// the current store - a done or failed row is overwritten
// in place, and a recovered stale task's died-mid-run
// failure leaves no current-state trace). A failure is the
// signal of the four - a handed-off task that never landed
// its result in its chat - so the verdict is attention only
// when any failure was ever recorded or a line is
// unparseable, else clear. This text folds the four classes
// to counts only, on ONE line: queued, started, done, and
// failed counts, the distinct-title count as a number only,
// and the total. No stamp, no actor, no title, no failure
// reason, and no verbatim summary enters the text - the
// summaries carry task titles and failure reasons, which
// are the owner's words, and the fold consumes and never
// prints them. A pure read: it creates nothing, queues
// nothing, and drains nothing - the background seams
// themselves are untouched beyond riding their ONE writers.
export function parseBackgroundQueuedSummary(summary: string): { title: string } | null {
  const m = /^Handed off background task: (.+)$/.exec(summary);
  if (!m || !m[1].trim()) return null;
  return { title: m[1] };
}
export function parseBackgroundStartedSummary(summary: string): { title: string } | null {
  const m = /^Background task started: (.+)$/.exec(summary);
  if (!m || !m[1].trim()) return null;
  return { title: m[1] };
}
export function parseBackgroundDoneSummary(summary: string): { title: string } | null {
  const m = /^Background task finished in its chat: (.+)$/.exec(summary);
  if (!m || !m[1].trim()) return null;
  return { title: m[1] };
}
export function parseBackgroundFailedSummary(summary: string): { title: string } | null {
  const died = /^Background task died mid-run: (.+)$/.exec(summary);
  if (died) {
    if (!died[1].trim()) return null;
    return { title: died[1] };
  }
  const m = /^Background task failed: (.+) - (.+)$/.exec(summary);
  if (!m || !m[1].trim() || !m[2].trim()) return null;
  return { title: m[1] };
}

export function backgroundHistoryScorecardText(root: string): string {
  const queuedLines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-queued" });
  const startedLines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-started" });
  const doneLines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-done" });
  const failedLines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-failed" });
  let queued = 0;
  let started = 0;
  let done = 0;
  let failed = 0;
  let unparseable = 0;
  const titles = new Set<string>();
  for (const line of queuedLines) {
    const parsed = parseBackgroundQueuedSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    queued += 1;
    titles.add(parsed.title);
  }
  for (const line of startedLines) {
    const parsed = parseBackgroundStartedSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    started += 1;
    titles.add(parsed.title);
  }
  for (const line of doneLines) {
    const parsed = parseBackgroundDoneSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    done += 1;
    titles.add(parsed.title);
  }
  for (const line of failedLines) {
    const parsed = parseBackgroundFailedSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    failed += 1;
    titles.add(parsed.title);
  }
  const total = queuedLines.length + startedLines.length + doneLines.length + failedLines.length;
  const parts: string[] = [];
  parts.push("Background history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(queued) + " queued");
  parts.push(String(started) + " started");
  parts.push(String(done) + " done");
  parts.push(String(failed) + " failed");
  parts.push(String(titles.size) + " distinct titles");
  parts.push(String(total) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

const draining = new Set<string>();
export interface DrainDeps { runTurn: (chatId: string, content: string) => Promise<string>; maxPerDrain?: number }
export async function drainBackgroundTasks(root: string, deps: DrainDeps): Promise<{ ran: string[]; failed: string[]; recovered: string[] }> {
  const key = resolve(root);
  if (draining.has(key)) return { ran: [], failed: [], recovered: [] };
  draining.add(key);
  const ran: string[] = []; const failed: string[] = []; const recovered: string[] = [];
  try {
    // Recover first: a task still marked running long after its runner could
    // have finished means the runner died. Fail it loudly in its own chat.
    const now = Date.now();
    for (const t of listBackgroundTasks(root)) {
      if (t.status === "running" && t.startedAt && now - Date.parse(t.startedAt) > STALE_RUNNING_MS) {
        updateTaskRow(root, { ...t, status: "failed", finishedAt: new Date().toISOString(), result: "Runner stopped mid-task; marked failed by the next drain." });
        recovered.push(t.id);
        recordActivity(root, t.actor, "background-failed", backgroundDiedLedgerSummary(t.title));
      }
    }
    const limit = deps.maxPerDrain ?? 3;
    const queued = listBackgroundTasks(root).filter(t => t.status === "queued").slice(0, limit);
    for (const task of queued) {
      const current = getBackgroundTask(root, task.id);
      if (!current || current.status !== "queued") continue;
      const running: BackgroundTask = { ...current, status: "running", startedAt: new Date().toISOString() };
      updateTaskRow(root, running);
      recordActivity(root, current.actor, "background-started", backgroundStartedLedgerSummary(current.title));
      try {
        const reply = await deps.runTurn(current.chatId, current.prompt);
        const done = getBackgroundTask(root, task.id);
        if (done) updateTaskRow(root, { ...done, status: "done", finishedAt: new Date().toISOString(), result: reply.slice(0, 300) });
        ran.push(task.id);
        recordActivity(root, current.actor, "background-done", backgroundDoneLedgerSummary(current.title));
      } catch (e) {
        const message = backgroundFailureReason(e);
        const bad = getBackgroundTask(root, task.id);
        if (bad) updateTaskRow(root, { ...bad, status: "failed", finishedAt: new Date().toISOString(), result: message.slice(0, 300) });
        failed.push(task.id);
        recordActivity(root, current.actor, "background-failed", backgroundFailedSummary(current.title, e));
        // The failure is posted into the chat too: silence in the thread the
        // owner is watching would read as the task still running.
        try { const db = new ChatStore(root); try { db.add(current.chatId, "assistant", "Background task failed: " + current.title + " (" + message.slice(0, 200) + ")"); } finally { db.close(); } } catch { /* chat gone; the ledger line stands */ }
      }
    }
    return { ran, failed, recovered };
  } finally { draining.delete(key); }
}
