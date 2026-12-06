import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { AgentLoopJournal, assertLoopState, type LoopRecord } from "./agent-loop-journal.js";

// Agent loop state grading (gap found 2026-12-06,
// hourly run 12:04 EST, proven in that run's research):
// AgentLoopJournal get / list / all cast each stored
// row straight to LoopRecord, and the agent_loops
// table carries no CHECK constraint on state, so the
// record's classification rode every read ungraded
// while state IS the journal's classification: event()
// and the SQL in progress / finish accept only exactly
// "running", interruptOrphans fences only exactly
// "running", the inspect gate describes the state raw,
// and the CLI loop list prints it raw. Beside one clean
// control, a loop stored "RUNNING" (in truth live) read
// back raw through get / list / all, event() died on
// the false "Loop is not running", progress and finish
// both rejected, and interruptOrphans fenced the clean
// control while missing the folded loop entirely. The
// readers now grade every record they return and the
// grade propagates plainly (this store has no
// store-failure ledger seam for the journal). The
// stored value never enters the error: it is a stored
// value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-loop-state-shape-"));
}

function record(over: Record<string, unknown> = {}): LoopRecord {
  return {
    id: "loop-1", goal: "the goal", state: "running",
    created_at: "2026-12-06T00:00:00.000Z", updated_at: "2026-12-06T00:00:00.000Z",
    rounds: 0, calls: 0, result: null, ...over,
  } as LoopRecord;
}

/** Rewrite one stored loop's state through raw SQL, the
 *  shape a pre-grade record or a hand edit leaves. */
function rewriteState(dbPath: string, id: string, state: unknown): void {
  const db = openDatabase(dbPath);
  try { db.prepare("UPDATE agent_loops SET state=? WHERE id=?").run(state as never, id); }
  finally { db.close(); }
}

test("loop-state-shape: the grade dies named on every loop state outside the vocabulary", () => {
  for (const bad of ["RUNNING", "Completed", "FAILED", "done", "complete", "", 42, 0, null, undefined, true, { s: "running" }, ["running"]]) {
    assert.throws(
      () => assertLoopState(record({ state: bad })),
      /Agent loop state is not a known agent loop state/,
    );
  }
  for (const good of ["running", "completed", "failed", "interrupted"]) {
    assert.doesNotThrow(() => assertLoopState(record({ state: good })));
  }
});

test("loop-state-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertLoopState(record({ state: "RUNNING-secret-value" })),
    (error: unknown) => error instanceof Error && !error.message.includes("RUNNING-secret-value"),
  );
});

test("loop-state-shape: a folded state dies named at every journal read seam", () => {
  const dir = scratch();
  try {
    const dbPath = join(dir, "state.db");
    const journal = new AgentLoopJournal(dbPath);
    const bad = journal.create("folded goal");
    journal.create("clean goal");
    journal.close();
    rewriteState(dbPath, bad.id, "RUNNING");
    const reopened = new AgentLoopJournal(dbPath);
    try {
      assert.throws(() => reopened.get(bad.id), /Agent loop state is not a known agent loop state/);
      assert.throws(() => reopened.list(), /Agent loop state is not a known agent loop state/);
      assert.throws(() => reopened.all(), /Agent loop state is not a known agent loop state/);
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loop-state-shape: a clean journal reads back exactly through every seam", () => {
  const dir = scratch();
  try {
    const journal = new AgentLoopJournal(join(dir, "state.db"));
    const a = journal.create("goal a");
    const b = journal.create("goal b");
    const c = journal.create("goal c");
    journal.finish(b.id, "completed", "done");
    journal.finish(c.id, "failed", "nope");
    assert.equal(journal.get(a.id)?.state, "running");
    assert.equal(journal.get(b.id)?.state, "completed");
    assert.deepEqual(journal.list().map(r => r.state).sort(), ["completed", "failed", "running"]);
    assert.equal(journal.all().length, 3);
    assert.equal(journal.interruptOrphans(), 1);
    assert.equal(journal.get(a.id)?.state, "interrupted");
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loop-state-shape: an unknown id still reads as no loop, not a grade failure", () => {
  const dir = scratch();
  try {
    const journal = new AgentLoopJournal(join(dir, "state.db"));
    journal.create("only goal");
    assert.equal(journal.get("no-such-loop"), undefined);
    assert.deepEqual(journal.events("no-such-loop"), []);
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
