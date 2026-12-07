import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { assertCodingTaskStatus, codingSummary, getCodingTask, listCodingTasks, type CodingTask } from "./coding.js";

// Coding task status grading (gap found 2026-12-06,
// hourly run 03:04 EST, proven in that run's research):
// rowToTask cast each stored row straight to CodingTask,
// so status rode the fold ungraded while status IS the
// store's classification - the drain works only exactly
// "queued", stale recovery fails only exactly "running",
// the MAX_OPEN bound counts only exactly "queued" /
// "running", and codingSummary counts by exact match.
// Beside one clean queued task, records stored with
// status "QUEUED", 42, and "pending" read back raw, the
// folded "QUEUED" task was invisible to the drain, a
// stored "RUNNING" task with a long-stale startedAt was
// invisible to stale recovery, and the open count read 1
// of the 3 stored open tasks. The readers now grade
// every record they return and a grade failure
// propagates plainly - a shape failure is not a store
// failure, so no coding-store-failed line is ledgered
// for it. The stored value never enters the error: it is
// a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-coding-task-status-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task-1", actor: "sam", chatId: "chat-1", spec: "do the thing",
    title: "the thing", status: "queued", iterations: 0, maxIterations: 3,
    createdAt: "2026-12-06T00:00:00.000Z", startedAt: null, finishedAt: null,
    result: null, verification: null, changes: [], ...over,
  };
}

/** Write records straight into the registry, the shape
 *  a pre-grade record or a hand edit leaves. */
function seedRecords(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "coding.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS coding_tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    const ins = db.prepare("INSERT INTO coding_tasks (id, data) VALUES (?, ?)");
    for (const r of rows) ins.run(String(r.id), JSON.stringify(r));
  } finally { db.close(); }
}

test("coding-task-status-shape: the grade dies named on every status outside the vocabulary", () => {
  for (const bad of ["QUEUED", "Queued", "RUNNING", "DONE", "pending", "complete", "", 42, 0, null, undefined, true, { s: "queued" }, ["queued"]]) {
    assert.throws(
      () => assertCodingTaskStatus(record({ status: bad }) as never),
      /Coding task status is not a known coding status/,
    );
  }
  for (const good of ["queued", "running", "done", "blocked", "failed"]) {
    assert.doesNotThrow(() => assertCodingTaskStatus(record({ status: good }) as never));
  }
});

test("coding-task-status-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertCodingTaskStatus(record({ status: "QUEUED-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("QUEUED-secret-value"),
  );
});

test("coding-task-status-shape: a folded queued task fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ id: "task-2", status: "QUEUED" })]);
    assert.throws(() => listCodingTasks(root), /Coding task status is not a known coding status/);
    assert.throws(() => codingSummary(root), /Coding task status is not a known coding status/);
    // The grade runs outside the store-touch try: a
    // shape failure is not a store failure and ledgers
    // no coding-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "coding-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("coding-task-status-shape: a misshapen status dies named at the single-task read, and a clean registry reads back exactly", () => {
  const root = scratch();
  try {
    seedRecords(root, [record({ status: 42 })]);
    assert.throws(() => getCodingTask(root, "task-1"), /Coding task status is not a known coding status/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRecords(clean, [
      record(),
      record({ id: "task-2", status: "running", startedAt: "2026-12-06T00:01:00.000Z" }),
      record({ id: "task-3", status: "done" }),
      record({ id: "task-4", status: "blocked" }),
      record({ id: "task-5", status: "failed" }),
    ]);
    const items = listCodingTasks(clean) as CodingTask[];
    assert.equal(items.length, 5);
    assert.deepEqual(items.map(t => t.status), ["queued", "running", "done", "blocked", "failed"]);
    const summary = codingSummary(clean);
    assert.deepEqual(
      { queued: summary.queued, running: summary.running, done: summary.done, blocked: summary.blocked, failed: summary.failed },
      { queued: 1, running: 1, done: 1, blocked: 1, failed: 1 },
    );
    assert.equal(getCodingTask(clean, "task-3")?.status, "done");
    assert.equal(getCodingTask(clean, "no-such-task"), null);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "coding-store-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("coding-task-status-shape: status grades before the iteration counts, and a torn row keeps its standing contract", () => {
  const root = scratch();
  try {
    // Both fields misshapen: the classification dies
    // first, so the refusal names the status, not a
    // count the status would have classified.
    seedRecords(root, [record({ status: "QUEUED", iterations: "abc" })]);
    assert.throws(() => listCodingTasks(root), /Coding task status is not a known coding status/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const torn = scratch();
  try {
    mkdirSync(join(torn, ".sam"), { recursive: true });
    const db = openDatabase(join(torn, ".sam", "coding.db"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS coding_tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
      db.prepare("INSERT INTO coding_tasks (id, data) VALUES (?, ?)").run("torn-1", "{not json");
      db.prepare("INSERT INTO coding_tasks (id, data) VALUES (?, ?)").run("task-1", JSON.stringify(record()));
    } finally { db.close(); }
    const items = listCodingTasks(torn) as CodingTask[];
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "task-1");
  } finally { rmSync(torn, { recursive: true, force: true }); }
});
