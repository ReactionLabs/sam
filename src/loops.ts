import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, mkdirSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";
import { ChatStore } from "./chats.js";

/**
 * Open loops (Smarter-and-Smoother S2 carry-in + the SECOND
 * ANSWERS record Dip ruled 2026-11-09 17:51: "SAM should be able
 * to sit there and reason and answer you and come back with
 * another answer later or update").
 *
 * A loop is one question whose answer may change: the question,
 * the answer given, what would change it, and when to look
 * again. Loops live per profile in .sam/loops.db (UNIFICATION
 * item 4, eighth store). This module is the record and the
 * carry-in: at a new session's first turn the open loops ride
 * into the prompt (see recall.ts), so the owner is greeted on
 * known ground instead of a cold start. The heartbeat revisit
 * engine that re-checks due loops and posts updates is the
 * SECOND ANSWERS build proper (loop-revisit.ts); it consumes
 * dueLoops() and delivers under the notification-worthiness
 * law (S5), which is why the engine follows S5 in the queue.
 */

export interface OpenLoop {
  id: string;
  profile: string;
  chatId: string | null;
  question: string;
  answer: string;
  watchFor: string;
  dueAt: string;
  status: "open" | "closed";
  createdAt: string;
  closedAt?: string;
  lastCheckedAt?: string;
  // Revisit cadence in hours (SECOND ANSWERS): how far the next
  // look moves out after each check. Records written before the
  // revisit engine have no everyHours - loopIntervalHours derives
  // it from the first due window instead of stranding them.
  everyHours?: number;
  checks?: number;
  resolution?: string;
}

function loopsFile(root: string): string { return join(resolve(root), ".sam", "loops.json"); }
function loopsDbFile(root: string): string { return join(resolve(root), ".sam", "loops.db"); }
// Failure visibility (gap found 2026-11-14, hourly run
// 22:04 EST): the open-loop store holds the SECOND ANSWERS
// record - each loop's question, answer given, watchFor, and
// revisit cadence - and every touch opened it raw. listLoops
// rides recall (open loops carry into every new session's
// prompt), the status payload (dueLoops + openLoopCount),
// loop-revisit, and the CLI; the mutation doors ride
// sam_open_loop in chat, the revisit's reschedule / answer /
// adoption writes, and the CLI. A dead loops.db threw into
// whichever catch wrapped the call with the seam unnamed,
// and no loop-store-failed kind existed (loop-failed is the
// revisit's own re-check class, a different seam), so the
// class was uncountable, and any reader folding a dead store
// as "no loops" would silently drop every open loop dressed
// as an empty list. Now the store's touches own their
// failure (the events / failover / action-store precedent):
// a failed touch ledgers ONE loop-store-failed line (phase
// read for listLoops / getOpenLoop, write for insertLoop /
// updateLoopRow and every mutation door riding them; actor
// sam; the verbatim reason collapsed and capped; never any
// loop record - questions and answers are the owner's
// words, not failure data), tags the error, and rethrows
// exactly, so every caller's handling is unchanged and
// reads still fail closed. A touch already ledgered by an
// inner door keeps its one line and gains no second.
// Validation errors (missing question / watchFor) are not
// store failures and ledger nothing. An absent store still
// reads empty with no line and creates nothing, and torn
// row payloads still parse forgiving - only the store
// touch is guarded.
export type LoopStorePhase = "read" | "write";

export function loopStoreFailureSummary(phase: LoopStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Loop store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a loop-store-failed line carries (census sprint
 * 2026-11-17): recordLoopStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function loopStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordLoopStoreFailure(root: string, phase: LoopStorePhase, error: unknown): void {
  const reason = loopStoreFailureReason(error);
  recordActivity(root, "sam", "loop-store-failed", loopStoreFailureSummary(phase, reason));
}

function tagLoopStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { loopStoreLedgered?: boolean }).loopStoreLedgered = true;
  }
}

export function isLoopStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { loopStoreLedgered?: boolean }).loopStoreLedgered === true;
}

const LOOP_STORE_VALIDATION = [/^An open loop needs the question$/, /^An open loop needs what would change the answer \(watchFor\)$/];

function isLoopStoreValidation(error: unknown): boolean {
  return error instanceof Error && LOOP_STORE_VALIDATION.some(re => re.test(error.message));
}

function failLoopStore(root: string, phase: LoopStorePhase, error: unknown): never {
  if (!isLoopStoreLedgered(error) && !isLoopStoreValidation(error)) recordLoopStoreFailure(root, phase, error);
  if (!isLoopStoreValidation(error)) tagLoopStoreLedgered(error);
  throw error;
}

function openLoopsGuarded(root: string, phase: LoopStorePhase): Database.Database {
  try { return openLoopsStore(root); }
  catch (error) { failLoopStore(root, phase, error); }
}
// State convergence (UNIFICATION item 4, eighth store): the
// open-loop store is SQLite (.sam/loops.db, the
// actions/jobs/background/coding/engine pattern), one row per
// loop holding the loop's full JSON, rowid order = the old file
// order. The old loops.json ({version, loops}) was rewritten
// whole on every open, close, reschedule, answer update, and
// chat adoption, and three processes write this store (the
// dashboard/chat process opens loops through sam_open_loop, the
// heartbeat tick's revisit drain mutates them, the CLI opens,
// closes, and revisits on demand), so two writers holding the
// same snapshot silently lost the second one's record: a loop
// opened from a chat could vanish under a tick's reschedule
// save, and a resolved loop's close could revert to open and be
// revisited (and re-posted) again. Here each mutation is a
// single-row INSERT or UPDATE, and connections carry a
// busy_timeout (the F1 cross-process lock seam) so a writer
// waits out a peer's transaction instead of dying on "database
// is locked". First open imports a legacy loops.json in file
// order and renames it loops.json.migrated - imported, never
// deleted; a malformed file imports nothing and is left in
// place (the old reader read a malformed file as empty, so the
// shape matches). A pure read on an install with neither file
// creates nothing - the old read path even created the .sam
// directory as a side effect; that is gone for reads, so
// read-only audits stay read-only. The P9 backup snapshots
// every .sam/*.db generically, so the migrated store is carried
// with no backup change.
function openLoopsStore(root: string): Database.Database {
  const dir = join(resolve(root), ".sam");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("Unsafe SAM state directory");
  const db = openDatabase(loopsDbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS open_loops (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  migrateLegacyLoops(db, root);
  return db;
}
function migrateLegacyLoops(db: Database.Database, root: string): void {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM open_loops").get() as { n: number };
  if (n > 0) return;
  const file = loopsFile(root);
  if (!existsSync(file)) return;
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  const rows: unknown = Array.isArray(data) ? data
    : (data && typeof data === "object" ? (data as { loops?: unknown }).loops : undefined);
  if (!Array.isArray(rows)) return;
  const insert = db.prepare("INSERT OR IGNORE INTO open_loops (id, data) VALUES (?, ?)");
  const importAll = db.transaction((items: unknown[]) => {
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const loop = raw as Partial<OpenLoop>;
      if (typeof loop.id !== "string" || !loop.id) continue;
      insert.run(loop.id, JSON.stringify(loop));
    }
  });
  importAll(rows);
  renameSync(file, file + ".migrated");
}
function rowToLoop(data: string): OpenLoop | null {
  try { const value: unknown = JSON.parse(data); return value && typeof value === "object" ? value as OpenLoop : null; }
  catch { return null; }
}
function storeExists(root: string): boolean {
  return existsSync(loopsDbFile(root)) || existsSync(loopsFile(root));
}
// The readers grade the fields they compare (gap found
// 2026-12-04, hourly run 15:04 EST): rowToLoop casts the
// stored JSON straight to OpenLoop, so a stored row whose
// profile is not a string, whose status is not "open" or
// "closed", or whose dueAt is not a string used to fold
// silently at the comparison - a profile-filtered list read
// it as that profile holding no loops, a status-filtered
// read counted it as not-open, and dueLoops read it as
// never due, so a loop whose answer was past due never came
// up for its second answer and no surface said why. A
// present, non-null field of the wrong shape now dies on a
// named plain Error (the shape only, never the question,
// answer, or watchFor); an absent field keeps its standing
// read (a missing profile or status simply misses the
// filter, a missing dueAt is never due). The grade runs
// outside the store-touch try on purpose: a shape failure
// is not a store failure and ledgers no loop-store-failed
// line - the caller that acts on the read ledgers it
// (recall's fail-loops guard, the heartbeat tick's stage
// guard), and a read that only reports (the dashboard
// status) degrades to zero instead of taking its payload
// down. rowToLoop itself stays forgiving: a row that does
// not parse as JSON still reads as no loop, the standing
// torn-row shape.
function gradeLoopFilterField(l: OpenLoop, filter: { profile?: string; status?: "open" | "closed" }): void {
  if (filter.profile !== undefined && l.profile !== undefined && l.profile !== null && typeof l.profile !== "string") throw new Error("Open loop profile is not a string");
  if (filter.status !== undefined && l.status !== undefined && l.status !== null && l.status !== "open" && l.status !== "closed") throw new Error("Open loop status is not \"open\" or \"closed\"");
}
export function listLoops(root: string, filter?: { profile?: string; status?: "open" | "closed" }): OpenLoop[] {
  if (!storeExists(root)) return [];
  const db = openLoopsGuarded(root, "read");
  let rows: Array<{ data: string }>;
  try {
    rows = db.prepare("SELECT data FROM open_loops ORDER BY rowid").all() as Array<{ data: string }>;
  } catch (error) { failLoopStore(root, "read", error); }
  finally { db.close(); }
  const items: OpenLoop[] = [];
  for (const row of rows) { const loop = rowToLoop(row.data); if (loop) items.push(loop); }
  return items.filter(l => {
    gradeLoopFilterField(l, filter ?? {});
    return (filter?.profile === undefined || l.profile === filter.profile) &&
      (filter?.status === undefined || l.status === filter.status);
  });
}
export function getOpenLoop(root: string, id: string): OpenLoop | null {
  if (!storeExists(root)) return null;
  const db = openLoopsGuarded(root, "read");
  try {
    const row = db.prepare("SELECT data FROM open_loops WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? rowToLoop(row.data) : null;
  } catch (error) { failLoopStore(root, "read", error); }
  finally { db.close(); }
}
function insertLoop(root: string, item: OpenLoop): void {
  const db = openLoopsGuarded(root, "write");
  try { db.prepare("INSERT INTO open_loops (id, data) VALUES (?, ?)").run(item.id, JSON.stringify(item)); }
  catch (error) { failLoopStore(root, "write", error); }
  finally { db.close(); }
}
function updateLoopRow(root: string, item: OpenLoop): void {
  const db = openLoopsGuarded(root, "write");
  try { db.prepare("UPDATE open_loops SET data = ? WHERE id = ?").run(JSON.stringify(item), item.id); }
  catch (error) { failLoopStore(root, "write", error); }
  finally { db.close(); }
}
// The store's update door (the updateBackgroundTask /
// updateCodingTask / updateEngineTask precedent): patch one loop
// by id through the store's own shape. Returns the updated loop,
// or null when no such loop exists - and a miss on an install
// with no store at all creates nothing.
export function updateOpenLoop(root: string, id: string, patch: Partial<OpenLoop>): OpenLoop | null {
  if (!storeExists(root)) return null;
  const current = getOpenLoop(root, id);
  if (!current) return null;
  const next: OpenLoop = { ...current, ...patch, id: current.id };
  updateLoopRow(root, next);
  return next;
}

function normalizeLoopProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
/** The ONE source for why a loop cannot be opened for this
 *  profile: the name is not in the profile registry ("sam",
 *  the implicit core profile, plus every registered agent),
 *  so a loop bound to it would be revisited by a turn that
 *  resolves no registered profile and runs unscoped - no
 *  instructions, no connector pin, no law of the person it
 *  was meant to watch for. The terminal creation door (CLI
 *  `loops open`) rides this source and refuses before
 *  creating anything. When exactly one valid profile matches
 *  the bad name folded for case and separators, the refusal
 *  names it ("Second Shift" -> "second-shift"). Null means
 *  the profile can be named. The store itself stays
 *  permissive by design: a profile removed after a loop names
 *  it leaves the loop with its stored binding (the revisit's
 *  failure isolation records the dead re-check), and callers
 *  that name a profile by construction (the chat tool's
 *  actor, the loop-audit probe, the eval battery's scratch
 *  profile) are not gated here, so openLoop is NOT gated. */
export function loopProfileBlocker(root: string, profile: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(profile)) return null;
  const target = normalizeLoopProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeLoopProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in loop detail. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

/** The read door's name over the profile registry's ONE
 *  source: `loops list --profile <name>` was the one
 *  loops door that still rode its registry raw - open
 *  refuses an unknown profile through loopProfileBlocker
 *  and close resolves its id through findLoopToClose, but
 *  the list door passed the raw --profile value straight
 *  into listLoops, whose honest answer for a profile with
 *  no loops is an empty list, byte-identical to a
 *  registered profile that genuinely holds no open loops:
 *  a folded typo ("DIP" for "dip", "Second Shift" for
 *  "second-shift") silently read as that profile carrying
 *  NO open loops at all, at the door the owner uses to
 *  check what questions a profile is still watching -
 *  the preferences list phantom's shape, here over the
 *  SECOND ANSWERS record. loopListBlocker is this door's
 *  name over loopProfileBlocker (the ONE source the open
 *  door rides, so the loops doors can never drift): the
 *  CLI door resolves a GIVEN --profile FIRST and reads
 *  only a resolved name; no --profile still lists every
 *  profile, unchanged. An exact registered name (sam or
 *  a registered agent) reads no blocker, and its empty
 *  list then truly means no loops. listLoops itself
 *  stays permissive by design (recall, dueLoops, and the
 *  dashboard status name their profile by construction,
 *  and a profile removed after a loop names it leaves
 *  the loop readable at the store seam) - it is NOT
 *  gated here. */
export function loopListBlocker(root: string, profile: string): string | null {
  return loopProfileBlocker(root, profile);
}

export function findLoopsForList(root: string, profile?: string, status?: "open" | "closed"): OpenLoop[] {
  if (profile !== undefined) {
    const blocker = loopListBlocker(root, profile);
    if (blocker) throw new Error(blocker);
  }
  return listLoops(root, { profile, status });
}

export function openLoop(root: string, input: { profile: string; chatId?: string | null; question: string; answer?: string; watchFor: string; dueInHours?: number }): OpenLoop {
  const question = (input.question ?? "").trim();
  const watchFor = (input.watchFor ?? "").trim();
  if (!question) throw new Error("An open loop needs the question");
  if (!watchFor) throw new Error("An open loop needs what would change the answer (watchFor)");
  const hours = typeof input.dueInHours === "number" && Number.isFinite(input.dueInHours) && input.dueInHours > 0 ? input.dueInHours : 24;
  const now = new Date();
  const loop: OpenLoop = {
    id: randomUUID(),
    profile: input.profile,
    chatId: input.chatId ?? null,
    question,
    answer: (input.answer ?? "").trim(),
    watchFor,
    dueAt: new Date(now.getTime() + hours * 3_600_000).toISOString(),
    status: "open",
    createdAt: now.toISOString(),
    everyHours: hours,
    checks: 0,
  };
  insertLoop(root, loop);
  return loop;
}

export function closeLoop(root: string, id: string, resolution?: string): OpenLoop | null {
  const loop = getOpenLoop(root, id);
  if (!loop || loop.status === "closed") return null;
  loop.status = "closed";
  loop.closedAt = new Date().toISOString();
  if (resolution !== undefined) loop.resolution = resolution.slice(0, 2000);
  updateLoopRow(root, loop);
  return loop;
}

function normalizeLoopId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
/** How one loop is named in a close refusal: its id,
 *  profile, and status ONLY. A loop's question, answer,
 *  and watchFor are the owner's words (this module's own
 *  failure discipline: they are never failure or refusal
 *  data) and never enter a refusal. */
export function describeLoop(loop: OpenLoop): string {
  return loop.id + " (" + loop.profile + ", " + loop.status + ")";
}
/** The ONE source carrying the loop-close refusal
 *  (refusal-class sweep, 2026-11-28): the CLI `loops
 *  close <id>` door rode closeLoop alone and carried no
 *  description, so an unknown id - or a real loop id
 *  typed folded (upper-case, or without its hyphens) -
 *  silently returned {closed: null} with exit 0, naming
 *  nothing, at the door that retires a SECOND ANSWERS
 *  watch: a close the owner believes landed leaves the
 *  loop open and still revisiting, and an already-closed
 *  loop read exactly the same null, so open, closed, and
 *  never-existed were indistinguishable. Loops carry no
 *  human name: the id IS the key, so this blocker reads
 *  the loop registry alone for this door - an exact open
 *  loop reads no blocker; an exact already-closed loop
 *  refuses naming that state; anything else refuses with
 *  the value echoed, the loops named as the registry
 *  (id, profile, and status only, via describeLoop), and
 *  a fold correction when exactly one loop id matches
 *  folded for case and separators. Null means the id
 *  names an open loop that can be closed. */
export function loopCloseBlocker(root: string, value: unknown): string | null {
  const loops = listLoops(root);
  const registry = loops.length ? loops.map(describeLoop).join(", ") : "none recorded";
  if (typeof value === "string") {
    const exact = loops.find(l => l.id === value);
    if (exact) {
      if (exact.status === "open") return null;
      return "Loop \"" + value + "\" is already closed. Loops: " + registry;
    }
  }
  const target = typeof value === "string" ? normalizeLoopId(value) : "";
  const matches = target ? loops.filter(l => normalizeLoopId(l.id) === target) : [];
  const fix = matches.length === 1 ? matches[0]! : null;
  return "Unknown loop \"" + String(value) + "\". Loops: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
/** Resolve a loop-close target: the open loop the exact
 *  id names, or throw loopCloseBlocker. The CLI close
 *  door resolves through here before anything is closed
 *  and closes by the resolved id; closeLoop keeps its
 *  record-or-null contract for internal callers (the
 *  revisit engine closes by a stored id it already
 *  holds) - the store seam stays permissive by design. */
export function findLoopToClose(root: string, value: unknown): OpenLoop {
  const blocker = loopCloseBlocker(root, value);
  if (blocker) throw new Error(blocker);
  const found = getOpenLoop(root, value as string);
  if (!found) throw new Error(loopCloseBlocker(root, value) ?? "Unknown loop \"" + String(value) + "\"");
  return found;
}

// The revisit cadence: the stored everyHours when present, else
// the original due window (dueAt - createdAt) for records written
// before the engine existed, else the 24h openLoop default.
export function loopIntervalHours(loop: OpenLoop): number {
  if (typeof loop.everyHours === "number" && Number.isFinite(loop.everyHours) && loop.everyHours > 0) return loop.everyHours;
  const window = (Date.parse(loop.dueAt) - Date.parse(loop.createdAt)) / 3_600_000;
  if (Number.isFinite(window) && window > 0) return window;
  return 24;
}

function mutateLoop(root: string, id: string, fn: (loop: OpenLoop) => void): OpenLoop | null {
  const loop = getOpenLoop(root, id);
  if (!loop) return null;
  fn(loop);
  updateLoopRow(root, loop);
  return loop;
}

// The checks grade (2026-12-04, hourly run 16:04 EST): the
// revisit mutations increment checks, and `(loop.checks ?? 0) + 1`
// over a stored string concatenates ("3" -> "31" -> "311") and
// writes the corruption back on every revisit - the count is
// the one field both mutations key on, and neither graded it.
// A present, non-null checks that is not a non-negative safe
// integer dies on a named plain Error (the shape only, never
// the question, answer, or watchFor); absent or null keeps
// the standing count-from-zero read. Callers grade FIRST, before
// any field is mutated, so a corrupt row is never rewritten.
function nextCheckCount(loop: OpenLoop): number {
  if (loop.checks !== undefined && loop.checks !== null) {
    if (typeof loop.checks !== "number" || !Number.isSafeInteger(loop.checks) || loop.checks < 0) {
      throw new Error("Open loop checks is not a non-negative integer");
    }
    return loop.checks + 1;
  }
  return 1;
}

// One revisit happened: stamp the check, count it, and push the
// next look out by the loop's own interval. Used for unchanged
// verdicts and for failed re-checks alike - a loop that cannot be
// checked moves on instead of wedging every tick (the Phase C
// failure-isolation shape).
export function rescheduleLoop(root: string, id: string, now: Date = new Date()): OpenLoop | null {
  return mutateLoop(root, id, (loop) => {
    loop.checks = nextCheckCount(loop);
    loop.lastCheckedAt = now.toISOString();
    loop.dueAt = new Date(now.getTime() + loopIntervalHours(loop) * 3_600_000).toISOString();
  });
}

// A changed verdict: the new answer becomes the recorded answer
// (the next comparison judges against IT, not the stale one),
// the check is stamped, and the loop stays open on its interval.
export function updateLoopAnswer(root: string, id: string, answer: string, now: Date = new Date()): OpenLoop | null {
  return mutateLoop(root, id, (loop) => {
    loop.checks = nextCheckCount(loop);
    loop.answer = answer.trim().slice(0, 4000);
    loop.lastCheckedAt = now.toISOString();
    loop.dueAt = new Date(now.getTime() + loopIntervalHours(loop) * 3_600_000).toISOString();
  });
}

// A chatless loop adopts the revisit engine's check chat as its
// home chat on first revisit, so later updates have somewhere to
// land and the owner can open the thread.
export function adoptLoopChat(root: string, id: string, chatId: string): OpenLoop | null {
  return mutateLoop(root, id, (loop) => { if (!loop.chatId) loop.chatId = chatId; });
}

export function dueLoops(root: string, now: Date = new Date()): OpenLoop[] {
  // The dueAt grade rides the same gap (2026-12-04, hourly
  // run 15:04 EST): dueAt is the field this comparison keys
  // on, and a present, non-null dueAt that is not a string
  // used to fold as never due (a number against an ISO string
  // compares false), so the loop never came up for revisit
  // and no surface said why. It dies on the same named
  // message recall's loopLine uses for this field, so one
  // field has one vocabulary everywhere it is graded; an
  // absent or null dueAt keeps its standing never-due read.
  return listLoops(root, { status: "open" }).filter(l => {
    if (l.dueAt !== undefined && l.dueAt !== null && typeof l.dueAt !== "string") throw new Error("Open loop dueAt is not a string");
    return l.dueAt <= now.toISOString();
  });
}

export function openLoopCount(root: string): number {
  return listLoops(root, { status: "open" }).length;
}
