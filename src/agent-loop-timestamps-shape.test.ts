import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { AgentLoopJournal, assertLoopTimestamps, type LoopRecord } from "./agent-loop-journal.js";

// Agent loop timestamps grading (gap found 2026-12-06,
// hourly run 14:04 EST, proven in that run's research):
// AgentLoopJournal get / list / all graded state (the
// 12:04 grade) and counts (the 13:04 grade) and cast
// created_at and updated_at straight to LoopRecord, and
// the agent_loops table carries no CHECK constraint on
// either column either, so the record's stamps rode
// every read ungraded while the stamps ARE the
// journal's ordering and timeline evidence: list / all
// ORDER BY created_at DESC, and the CLI loop list and
// inspect print both stamps raw. Beside one clean
// control, a loop stored with created_at as the number
// 9999999999999 read back through get as the string
// "9999999999999.0" and sorted FIRST in list, ahead of
// the genuinely newer clean control, and a loop stored
// with updated_at "not-a-date" read it back raw. The
// readers now grade every record they return and the
// grade propagates plainly (this store has no
// store-failure ledger seam for the journal). The
// stored value never enters the error: it is a stored
// value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-loop-timestamps-shape-"));
}

function record(over: Record<string, unknown> = {}): LoopRecord {
  return {
    id: "loop-1", goal: "the goal", state: "running",
    created_at: "2026-12-06T00:00:00.000Z", updated_at: "2026-12-06T00:00:00.000Z",
    rounds: 0, calls: 0, result: null, ...over,
  } as LoopRecord;
}

/** Rewrite one stored loop's timestamps through raw SQL,
 *  the shape a pre-grade record or a hand edit leaves. */
function rewriteTimestamps(dbPath: string, id: string, created_at: unknown, updated_at: unknown): void {
  const db = openDatabase(dbPath);
  try { db.prepare("UPDATE agent_loops SET created_at=?, updated_at=? WHERE id=?").run(created_at as never, updated_at as never, id); }
  finally { db.close(); }
}

test("loop-timestamps-shape: the grade dies named on every misshapen created_at or updated_at", () => {
  for (const bad of [9999999999999, 0, "not-a-date", "9999999999999.0", "2026-12-06", "2026-12-06 00:00:00", "2026-12-06T00:00:00Z", "2026-12-06T00:00:00.000+00:00", "", null, undefined, true, { at: 1 }, ["2026-12-06T00:00:00.000Z"]]) {
    assert.throws(
      () => assertLoopTimestamps(record({ created_at: bad })),
      /Agent loop created_at is not an ISO timestamp/,
    );
    assert.throws(
      () => assertLoopTimestamps(record({ updated_at: bad })),
      /Agent loop updated_at is not an ISO timestamp/,
    );
  }
  for (const good of ["2026-12-06T00:00:00.000Z", "2026-01-01T00:00:00.001Z", "1999-12-31T23:59:59.999Z"]) {
    assert.doesNotThrow(() => assertLoopTimestamps(record({ created_at: good, updated_at: good })));
  }
});

test("loop-timestamps-shape: the grade's errors never carry the stored value", () => {
  assert.throws(
    () => assertLoopTimestamps(record({ created_at: "not-a-date-secret-value" })),
    (error: unknown) => error instanceof Error && !error.message.includes("not-a-date-secret-value"),
  );
  assert.throws(
    () => assertLoopTimestamps(record({ updated_at: "garbage-secret-value" })),
    (error: unknown) => error instanceof Error && !error.message.includes("garbage-secret-value"),
  );
});

test("loop-timestamps-shape: misshapen timestamps die named at every journal read seam", () => {
  const dir = scratch();
  try {
    const dbPath = join(dir, "timestamps.db");
    const journal = new AgentLoopJournal(dbPath);
    const bad = journal.create("corrupt timestamps goal");
    journal.create("clean goal");
    journal.close();
    rewriteTimestamps(dbPath, bad.id, 9999999999999, "2026-12-06T00:00:00.000Z");
    const reopened = new AgentLoopJournal(dbPath);
    try {
      assert.throws(() => reopened.get(bad.id), /Agent loop created_at is not an ISO timestamp/);
      assert.throws(() => reopened.list(), /Agent loop created_at is not an ISO timestamp/);
      assert.throws(() => reopened.all(), /Agent loop created_at is not an ISO timestamp/);
    } finally { reopened.close(); }
    rewriteTimestamps(dbPath, bad.id, "2026-12-06T00:00:00.000Z", "not-a-date");
    const reopened2 = new AgentLoopJournal(dbPath);
    try {
      assert.throws(() => reopened2.get(bad.id), /Agent loop updated_at is not an ISO timestamp/);
      assert.throws(() => reopened2.list(), /Agent loop updated_at is not an ISO timestamp/);
      assert.throws(() => reopened2.all(), /Agent loop updated_at is not an ISO timestamp/);
    } finally { reopened2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loop-timestamps-shape: a clean journal reads back exactly through every seam", () => {
  const dir = scratch();
  try {
    const journal = new AgentLoopJournal(join(dir, "timestamps.db"));
    const a = journal.create("goal a");
    const b = journal.create("goal b");
    journal.progress(a.id, 2, 7);
    journal.finish(b.id, "completed", "done");
    const readA = journal.get(a.id);
    assert.equal(readA?.created_at, a.created_at);
    assert.match(readA?.updated_at ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(journal.list().length, 2);
    assert.equal(journal.all().length, 2);
    assert.equal(journal.interruptOrphans(), 1);
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loop-timestamps-shape: an unknown id still reads as no loop, not a grade failure", () => {
  const dir = scratch();
  try {
    const journal = new AgentLoopJournal(join(dir, "timestamps.db"));
    journal.create("only goal");
    assert.equal(journal.get("no-such-loop"), undefined);
    assert.deepEqual(journal.events("no-such-loop"), []);
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
