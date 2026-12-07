import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { AgentLoopJournal, assertLoopEvent, type LoopEvent } from "./agent-loop-journal.js";

// Agent loop event grading (gap found 2026-12-06,
// hourly run 15:04 EST, proven in that run's research):
// AgentLoopJournal events() cast each stored
// agent_loop_events row straight to its return type,
// and the table carries no CHECK constraint on event
// or at, so a stored event outside the writers' shape
// rode the read ungraded while the events ARE the
// journal's evidence trail: the CLI loop inspect door
// prints them raw as the proof of what a loop did,
// ordered by seq. Beside one clean control, an event
// row stored with event "Started" and at "not-a-date"
// read back raw through events(). The reader now
// grades every row it returns and the grade propagates
// plainly (this store has no store-failure ledger seam
// for the journal). The stored value never enters the
// error: it is a stored value, not a shape fact.
// detail is the caller's free text, content not shape,
// and is not graded.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-loop-event-shape-"));
}

function eventRow(over: Record<string, unknown> = {}): LoopEvent {
  return {
    seq: 1, event: "started", detail: "Goal accepted",
    at: "2026-12-06T00:00:00.000Z", ...over,
  } as LoopEvent;
}

/** Rewrite one stored event row through raw SQL, the
 *  shape a pre-grade record or a hand edit leaves. */
function rewriteEvent(dbPath: string, loopId: string, event: unknown, at: unknown): void {
  const db = openDatabase(dbPath);
  try { db.prepare("UPDATE agent_loop_events SET event=?, at=? WHERE loop_id=?").run(event as never, at as never, loopId); }
  finally { db.close(); }
}

test("loop-event-shape: the grade dies named on every misshapen seq, event name, or at", () => {
  for (const bad of [0, -1, 2.5, "1", "abc", null, undefined, true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => assertLoopEvent(eventRow({ seq: bad })),
      /Agent loop event seq is not a positive integer/,
    );
  }
  for (const bad of ["Started", "STARTED", "has space", "has-dash", "dot.name", "", "a".repeat(41), 7, null, undefined, ["started"]]) {
    assert.throws(
      () => assertLoopEvent(eventRow({ event: bad })),
      /Agent loop event name is not a valid loop event name/,
    );
  }
  for (const bad of [9999999999999, 0, "not-a-date", "2026-12-06", "2026-12-06T00:00:00Z", "2026-12-06T00:00:00.000+00:00", "", null, undefined, true]) {
    assert.throws(
      () => assertLoopEvent(eventRow({ at: bad })),
      /Agent loop event at is not an ISO timestamp/,
    );
  }
  for (const good of [eventRow(), eventRow({ seq: 42, event: "progress_made", at: "1999-12-31T23:59:59.999Z" })]) {
    assert.doesNotThrow(() => assertLoopEvent(good));
  }
});

test("loop-event-shape: the grade's errors never carry the stored value", () => {
  assert.throws(
    () => assertLoopEvent(eventRow({ event: "SecretEventName" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretEventName"),
  );
  assert.throws(
    () => assertLoopEvent(eventRow({ at: "not-a-date-secret-value" })),
    (error: unknown) => error instanceof Error && !error.message.includes("not-a-date-secret-value"),
  );
});

test("loop-event-shape: misshapen event rows die named at the events read seam", () => {
  const dir = scratch();
  try {
    const dbPath = join(dir, "events.db");
    const journal = new AgentLoopJournal(dbPath);
    const bad = journal.create("corrupt events goal");
    journal.create("clean goal");
    journal.close();
    rewriteEvent(dbPath, bad.id, "Started", "2026-12-06T00:00:00.000Z");
    const reopened = new AgentLoopJournal(dbPath);
    try {
      assert.throws(() => reopened.events(bad.id), /Agent loop event name is not a valid loop event name/);
    } finally { reopened.close(); }
    rewriteEvent(dbPath, bad.id, "started", "not-a-date");
    const reopened2 = new AgentLoopJournal(dbPath);
    try {
      assert.throws(() => reopened2.events(bad.id), /Agent loop event at is not an ISO timestamp/);
    } finally { reopened2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loop-event-shape: a clean journal's events read back exactly through the seam", () => {
  const dir = scratch();
  try {
    const journal = new AgentLoopJournal(join(dir, "events.db"));
    const a = journal.create("goal a");
    journal.event(a.id, "checkpoint", "round 1 done");
    const events = journal.events(a.id);
    assert.equal(events.length, 2);
    assert.equal(events[0].event, "started");
    assert.equal(events[0].detail, "Goal accepted");
    assert.equal(events[1].event, "checkpoint");
    assert.equal(events[1].detail, "round 1 done");
    assert.ok(events[0].seq < events[1].seq);
    for (const row of events) assert.match(row.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loop-event-shape: an unknown id still reads as no events, not a grade failure", () => {
  const dir = scratch();
  try {
    const journal = new AgentLoopJournal(join(dir, "events.db"));
    journal.create("only goal");
    assert.deepEqual(journal.events("no-such-loop"), []);
    journal.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
