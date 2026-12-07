import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { AgentLoopJournal, assertLoopCounts, type LoopRecord } from "./agent-loop-journal.js";

// Agent loop counts grading (gap found 2026-12-06,
// hourly run 13:04 EST, proven in that run's research):
// AgentLoopJournal get / list / all graded state (the
// 12:04 grade) and cast rounds and calls straight to
// LoopRecord, and the agent_loops table carries no
// CHECK constraint on rounds or calls either, so the
// record's counters rode every read ungraded while the
// counters ARE the journal's progress evidence:
// progress()'s SQL is a monotonic guard keyed on the
// stored values, the CLI loop list and inspect read
// them raw, and the subagent runner rides
// journal.progress as a checkpoint. Beside one clean
// control, a loop stored with rounds "abc" read back
// raw through get / list and progress died on the false
// "Loop progress rejected" forever, and a loop stored
// with rounds -4 and calls 2.5 read both back raw. The
// readers now grade every record they return and the
// grade propagates plainly (this store has no
// store-failure ledger seam for the journal). The
// stored value never enters the error: it is a stored
// value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-loop-counts-shape-"));
}

function record(over: Record<string, unknown> = {}): LoopRecord {
  return {
    id: "loop-1", goal: "the goal", state: "running",
    created_at: "2026-12-06T00:00:00.000Z", updated_at: "2026-12-06T00:00:00.000Z",
    rounds: 0, calls: 0, result: null, ...over,
  } as LoopRecord;
}

/** Rewrite one stored loop's counters through raw SQL,
 *  the shape a pre-grade record or a hand edit leaves. */
function rewriteCounts(dbPath: string, id: string, rounds: unknown, calls: unknown): void {
  const db = openDatabase(dbPath);
  try { db.prepare("UPDATE agent_loops SET rounds=?, calls=? WHERE id=?").run(rounds as never, calls as never, id); }
  finally { db.close(); }
}

test("loop-counts-shape: the grade dies named on every misshapen rounds or calls", () => {
  for (const bad of ["abc", "3", 2.5, -1, -4, NaN, Number.MAX_SAFE_INTEGER + 1, null, undefined, true, { n: 1 }, [1]]) {
    assert.throws(
      () => assertLoopCounts(record({ rounds: bad })),
      /Agent loop rounds is not a non-negative integer/,
    );
    assert.throws(
      () => assertLoopCounts(record({ calls: bad })),
      /Agent loop calls is not a non-negative integer/,
    );
  }
  for (const good of [0, 1, 100, 1000]) {
    assert.doesNotThrow(() => assertLoopCounts(record({ rounds: good, calls: good })));
  }
});

test("loop-counts-shape: the grade's errors never carry the stored value", () => {
  assert.throws(
    () => assertLoopCounts(record({ rounds: "abc-secret-value" })),
    (error: unknown) => error instanceof Error && !error.message.includes("abc-secret-value"),
  );
  assert.throws(
    () => assertLoopCounts(record({ calls: "xyz-secret-value" })),
    (error: unknown) => error instanceof Error && !error.message.includes("xyz-secret-value"),
  );
});

test("loop-counts-shape: misshapen counters die named at every journal read seam", () => {
  const dir = scratch();
  try {
    const dbPath = join(dir, "counts.db");
    const journal = new AgentLoopJournal(dbPath);
    const bad = journal.create("corrupt counts goal");
    journal.create("clean goal");
    journal.close();
    rewriteCounts(dbPath, bad.id, "abc", 0);
    const reopened = new AgentLoopJournal(dbPath);
    try {
      assert.throws(() => reopened.get(bad.id), /Agent loop rounds is not a non-negative integer/);
      assert.throws(() => reopened.list(), /Agent loop rounds is not a non-negative integer/);
      assert.throws(() => reopened.all(), /Agent loop rounds is not a non-negative integer/);
    } finally { reopened.close(); }
    rewriteCounts(dbPath, bad.id, 0, 2.5);
    const reopened2 = new AgentLoopJournal(dbPath);
    try {
      assert.throws(() => reopened2.get(bad.id), /Agent loop calls is not a non-negative integer/);
      assert.throws(() => reopened2.list(), /Agent loop calls is not a non-negative integer/);
      assert.throws(() => reopened2.all(), /Agent loop calls is not a non-negative integer/);
    } finally { reopened2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loop-counts-shape: a clean journal reads back exactly through every seam", () => {
  const dir = scratch();
  try {
    const journal = new AgentLoopJournal(join(dir, "counts.db"));
    const a = journal.create("goal a");
    const b = journal.create("goal b");
    journal.progress(a.id, 2, 7);
    journal.progress(b.id, 1, 3);
    journal.finish(b.id, "completed", "done");
    assert.equal(journal.get(a.id)?.rounds, 2);
    assert.equal(journal.get(a.id)?.calls, 7);
    assert.equal(journal.get(b.id)?.rounds, 1);
    assert.deepEqual(journal.list().map(r => r.calls).sort((x, y) => x - y), [3, 7]);
    assert.equal(journal.all().length, 2);
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loop-counts-shape: an unknown id still reads as no loop, not a grade failure", () => {
  const dir = scratch();
  try {
    const journal = new AgentLoopJournal(join(dir, "counts.db"));
    journal.create("only goal");
    assert.equal(journal.get("no-such-loop"), undefined);
    assert.deepEqual(journal.events("no-such-loop"), []);
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
