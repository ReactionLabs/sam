import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type LoopState = "running" | "completed" | "failed" | "interrupted";
const LOOP_STATES: readonly string[] = ["running", "completed", "failed", "interrupted"];
// State shape grading (gap found 2026-12-06, hourly run
// 12:04 EST): the journal classification seam of the
// grading series. get / list / all cast each stored row
// straight to LoopRecord, and the agent_loops table
// carries no CHECK constraint on state (the approvals
// and tasks tables do; this one never got one), so a
// stored state outside the vocabulary read back raw
// while state IS the journal's classification: event()
// and the SQL in progress / finish accept only exactly
// "running", interruptOrphans fences only exactly
// "running", the inspect gate describes the state raw,
// and the CLI loop list prints it raw. Proven against
// the built dist on scratch beside one clean control: a
// loop stored "RUNNING" (in truth live) read back raw,
// event() died on the false "Loop is not running",
// progress and finish both rejected, and
// interruptOrphans fenced the clean control while
// missing the folded loop entirely - a crashed folded
// loop would never be fenced on restart. The readers
// (get / list / all, the folds every loop reader
// rides) now grade every returned record through this
// seam: a stored state that is not exactly one of the
// four known states dies on this named plain Error
// (the shape only, never the value), propagating
// plainly (this store has no store-failure ledger seam
// for the journal - the team-runtime precedent).
// Per-record isolation is impossible by the fold
// logic: list / all fold the whole registry into the
// CLI list door and the inspect gate, so a skipped
// record would silently drop a loop from all of them.
// create / finish / interruptOrphans write every state
// by construction, so a value outside the vocabulary
// exists only from a pre-grade record or a hand edit
// of the journal db.
export function assertLoopState(record: LoopRecord): void {
  if (typeof record.state !== "string" || !LOOP_STATES.includes(record.state)) throw Error("Agent loop state is not a known agent loop state");
}
// Counts shape grading (gap found 2026-12-06, hourly run
// 13:04 EST): the counters seam of the grading series, in
// the same store as the state grade above. get / list /
// all graded state and cast rounds and calls straight to
// LoopRecord, and the agent_loops table carries no CHECK
// constraint on rounds or calls either (both are bare
// INTEGER columns), so a stored counter outside the
// writers' shape read back raw while the counters ARE
// the journal's progress evidence: progress()'s SQL is
// a monotonic guard keyed on the stored values (WHERE
// rounds<=? AND calls<=?), the CLI loop list and inspect
// read them raw, and the subagent runner rides
// journal.progress as a checkpoint on every loop it
// runs. Proven against the built dist on scratch beside
// one clean control: a loop stored with rounds "abc"
// read back raw through get / list, and progress died on
// "Loop progress rejected" - the caller's own valid
// checkpoint refused forever, dressed as a caller
// regression - and a loop stored with rounds -4 and
// calls 2.5 read both back raw before progress silently
// overwrote them. The readers now grade every returned
// record through this seam beside assertLoopState: a
// stored rounds or calls that is not a non-negative safe
// integer dies on its named plain Error (the shape only,
// never the value), propagating plainly (this store has
// no store-failure ledger seam for the journal - the
// team-runtime precedent, same as the state grade).
// Per-record isolation is impossible by the fold logic,
// for the state grade's reason. create writes 0 / 0 and
// progress validates its inputs before writing, so a
// value outside the shape exists only from a pre-grade
// record or a hand edit of the journal db.
export function assertLoopCounts(record: LoopRecord): void {
  if (typeof record.rounds !== "number" || !Number.isSafeInteger(record.rounds) || record.rounds < 0) throw Error("Agent loop rounds is not a non-negative integer");
  if (typeof record.calls !== "number" || !Number.isSafeInteger(record.calls) || record.calls < 0) throw Error("Agent loop calls is not a non-negative integer");
}
// Timestamps shape grading (gap found 2026-12-06, hourly
// run 14:04 EST): the timestamps seam of the grading
// series, in the same store as the state (12:04) and
// counts (13:04) grades above. get / list / all graded
// state and counts and cast created_at and updated_at
// straight to LoopRecord, and the agent_loops table
// carries no CHECK constraint on either column, so a
// stored stamp outside the writers' shape read back raw
// while the stamps ARE the journal's ordering and
// timeline evidence: list / all ORDER BY created_at
// DESC (the registry order the CLI loop list and the
// inspect gate fold over), and the CLI list / inspect
// print both stamps raw. Proven against the built dist
// on scratch beside one clean control: a loop stored
// with created_at as the number 9999999999999 read back
// through get as the string "9999999999999.0" and sorted
// FIRST in list, ahead of the genuinely newer clean
// control, and a loop stored with updated_at
// "not-a-date" read it back raw. The readers now grade
// every returned record through this seam beside
// assertLoopState and assertLoopCounts: a stored
// created_at or updated_at that is not exactly the
// writers' ISO shape (the toISOString pattern naming a
// parseable instant) dies on its named plain Error (the
// shape only, never the value), propagating plainly
// (this store has no store-failure ledger seam for the
// journal - the team-runtime precedent, same as the
// state and counts grades). Per-record isolation is
// impossible by the fold logic, for the state grade's
// reason. create / event / progress / finish /
// interruptOrphans all write new Date().toISOString()
// and nothing else, so a value outside the shape exists
// only from a pre-grade record or a hand edit of the
// journal db.
const LOOP_TIMESTAMP_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function isLoopTimestamp(value: unknown): boolean {
  return typeof value === "string" && LOOP_TIMESTAMP_SHAPE.test(value) && !Number.isNaN(Date.parse(value));
}
export function assertLoopTimestamps(record: LoopRecord): void {
  if (!isLoopTimestamp(record.created_at)) throw Error("Agent loop created_at is not an ISO timestamp");
  if (!isLoopTimestamp(record.updated_at)) throw Error("Agent loop updated_at is not an ISO timestamp");
}
// Event shape grading (gap found 2026-12-06, hourly run
// 15:04 EST): the events seam of the grading series, in
// the same store as the state (12:04), counts (13:04),
// and timestamps (14:04) grades above. events() cast
// each stored agent_loop_events row straight to its
// return type, and the table carries no CHECK
// constraint on event or at (both bare TEXT), so a
// stored event outside the writers' shape read back
// raw while the events ARE the journal's evidence
// trail: the CLI loop inspect door prints them raw as
// the proof of what a loop did, ordered by seq. Proven
// against the built dist on scratch beside one clean
// control: an event row stored with event "Started"
// and at "not-a-date" read back raw through events(),
// while the clean control read exactly. The readers
// now grade every returned row through this seam: a
// stored seq that is not a positive safe integer, an
// event name outside the writers' pattern, or an at
// outside the writers' ISO shape dies on its named
// plain Error (the shape only, never the value),
// propagating plainly (this store has no store-failure
// ledger seam for the journal - the team-runtime
// precedent, same as the state, counts, and timestamps
// grades). detail is the caller's free text, content
// not shape, and is not graded. event() validates its
// inputs and writes at as new Date().toISOString() and
// nothing else, and seq is the AUTOINCREMENT rowid, so
// a value outside the shape exists only from a
// pre-grade record or a hand edit of the journal db.
const LOOP_EVENT_NAME_SHAPE = /^[a-z_]{1,40}$/;
export type LoopEvent = { seq: number; event: string; detail: string; at: string };
export function assertLoopEvent(record: LoopEvent): void {
  if (typeof record.seq !== "number" || !Number.isSafeInteger(record.seq) || record.seq < 1) throw Error("Agent loop event seq is not a positive integer");
  if (typeof record.event !== "string" || !LOOP_EVENT_NAME_SHAPE.test(record.event)) throw Error("Agent loop event name is not a valid loop event name");
  if (!isLoopTimestamp(record.at)) throw Error("Agent loop event at is not an ISO timestamp");
}
function gradeLoopEvents(records: LoopEvent[]): LoopEvent[] {
  for (const record of records) assertLoopEvent(record);
  return records;
}
function gradeLoop(record: LoopRecord | undefined): LoopRecord | undefined {
  if (record) { assertLoopState(record); assertLoopCounts(record); assertLoopTimestamps(record); }
  return record;
}
function gradeLoops(records: LoopRecord[]): LoopRecord[] {
  for (const record of records) { assertLoopState(record); assertLoopCounts(record); assertLoopTimestamps(record); }
  return records;
}
export type LoopRecord = {
  id: string; goal: string; state: LoopState; created_at: string;
  updated_at: string; rounds: number; calls: number; result: string | null;
};

/** Durable event journal. It records evidence, never auto-replays an action after a crash. */
export class AgentLoopJournal {
  private db: Database.Database;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabase(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_loops (
        id TEXT PRIMARY KEY, goal TEXT NOT NULL, state TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        rounds INTEGER NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0,
        result TEXT
      );
      CREATE TABLE IF NOT EXISTS agent_loop_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, loop_id TEXT NOT NULL,
        event TEXT NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL,
        FOREIGN KEY(loop_id) REFERENCES agent_loops(id)
      );
      CREATE INDEX IF NOT EXISTS agent_loop_events_idx ON agent_loop_events(loop_id,seq);
    `);
  }
  create(goal: string): LoopRecord {
    if (!goal.trim() || goal.length > 4000) throw new Error("Invalid agent goal");
    const now = new Date().toISOString();
    const record: LoopRecord = { id: randomUUID(), goal, state: "running", created_at: now,
      updated_at: now, rounds: 0, calls: 0, result: null };
    this.db.prepare(`INSERT INTO agent_loops
      (id,goal,state,created_at,updated_at,rounds,calls,result)
      VALUES (@id,@goal,@state,@created_at,@updated_at,@rounds,@calls,@result)`).run(record);
    this.event(record.id,"started","Goal accepted");
    return record;
  }
  event(id: string, event: string, detail: string): void {
    if (!/^[a-z_]{1,40}$/.test(event) || detail.length > 1000) throw new Error("Invalid loop event");
    const tx = this.db.transaction(() => {
      const loop = this.get(id);
      if (!loop) throw new Error("Loop not found");
      if (loop.state !== "running") throw new Error("Loop is not running");
      this.db.prepare("INSERT INTO agent_loop_events(loop_id,event,detail,at) VALUES (?,?,?,?)")
        .run(id,event,detail,new Date().toISOString());
      this.db.prepare("UPDATE agent_loops SET updated_at=? WHERE id=?").run(new Date().toISOString(),id);
    });
    tx();
  }
  progress(id: string, rounds: number, calls: number): void {
    if (!Number.isSafeInteger(rounds) || !Number.isSafeInteger(calls) ||
        rounds < 0 || calls < 0 || rounds > 100 || calls > 1000)
      throw new Error("Invalid loop progress");
    const result = this.db.prepare(`UPDATE agent_loops SET rounds=?, calls=?, updated_at=?
      WHERE id=? AND state='running' AND rounds<=? AND calls<=?`)
      .run(rounds,calls,new Date().toISOString(),id,rounds,calls);
    if (result.changes !== 1) throw new Error("Loop progress rejected");
  }
  finish(id: string, state: Exclude<LoopState,"running">, result: string): void {
    if (result.length > 8000) throw new Error("Loop result too large");
    const update = this.db.prepare(`UPDATE agent_loops SET state=?, result=?, updated_at=?
      WHERE id=? AND state='running'`).run(state,result,new Date().toISOString(),id);
    if (update.changes !== 1) throw new Error("Loop transition rejected");
  }
  get(id: string): LoopRecord | undefined {
    return gradeLoop(this.db.prepare("SELECT * FROM agent_loops WHERE id=?").get(id) as LoopRecord | undefined);
  }
  events(id: string): LoopEvent[] {
    return gradeLoopEvents(this.db.prepare("SELECT seq,event,detail,at FROM agent_loop_events WHERE loop_id=? ORDER BY seq")
      .all(id) as LoopEvent[]);
  }
  list(limit = 20): LoopRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("Invalid loop list limit");
    return gradeLoops(this.db.prepare("SELECT * FROM agent_loops ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as LoopRecord[]);
  }
  /** Every loop in the journal, newest first, with no limit:
   *  the registry enumeration the inspect gate reads (list
   *  above keeps its capped contract for display callers). */
  all(): LoopRecord[] {
    return gradeLoops(this.db.prepare("SELECT * FROM agent_loops ORDER BY created_at DESC, rowid DESC")
      .all() as LoopRecord[]);
  }
  /** On restart, old running loops become interrupted. Never replay tool calls automatically. */
  interruptOrphans(): number {
    return this.db.prepare(`UPDATE agent_loops SET state='interrupted',
      result='Process ended before completion; inspect evidence before resuming',
      updated_at=? WHERE state='running'`).run(new Date().toISOString()).changes;
  }
  close(): void { this.db.close(); }
}

function normalizeLoopId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function describeLoop(record: LoopRecord): string {
  return record.id + " (state \"" + record.state + "\")";
}
/** The loop gate for the loop inspect door (refusal-class
 *  sweep, 2026-12-01): CLI `loop inspect <id>` rode
 *  AgentLoopJournal.get / events with a raw id, so an
 *  unknown id - or a real loop id typed folded (upper-case,
 *  or without its hyphens) - printed {loop: null, events: []}
 *  and exited 0, byte-identical to the answer a script would
 *  read as "no such loop, nothing happened", at the door the
 *  owner uses to read back one loop's evidence after a crash
 *  (scratch proof 2026-12-01: a phantom id and the folded
 *  form of a planted loop both printed null/[] exit 0, while
 *  the exact id read the loop back). loopInspectBlocker is
 *  the ONE source over the loop registry for this door: an
 *  exact id in ANY state reads no blocker (inspect is a pure
 *  read, and a finished or interrupted loop stays
 *  inspectable - that is the door's whole purpose); anything
 *  else refuses with the value echoed and the loops named as
 *  the registry, each described ONLY by id and state via
 *  describeLoop - a loop's goal and result are the owner's
 *  words and never enter a refusal - plus a fold correction
 *  when exactly one loop id matches folded for case and
 *  separators via normalizeLoopId. findLoopForInspect
 *  resolves an exact id or throws the blocker, and the CLI
 *  door rides the resolved canonical id into events. get
 *  keeps its undefined contract for internal callers (the
 *  journal's own event seam rides it and throws its own
 *  "Loop not found") - the seam stays as it is by design. */
export function loopInspectBlocker(journal: AgentLoopJournal, value: unknown): string | null {
  const items = journal.all();
  if (typeof value === "string" && items.some(r => r.id === value)) return null;
  const registry = items.length ? items.map(describeLoop).join(", ") : "none";
  const target = typeof value === "string" ? normalizeLoopId(value) : "";
  const matches = target ? items.filter(r => normalizeLoopId(r.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown loop \"" + String(value) + "\". Loops: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}
export function findLoopForInspect(journal: AgentLoopJournal, id: string): LoopRecord {
  const found = journal.get(id);
  if (found) return found;
  throw new Error(loopInspectBlocker(journal, id) ?? "Unknown loop \"" + id + "\"");
}
