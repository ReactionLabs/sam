import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { assertCodingTaskIterations, getCodingTask, listCodingTasks, type CodingTask } from "./coding.js";

// Coding task iteration grading (gap found 2026-12-05,
// hourly run 19:04 EST, proven in that run's research):
// rowToTask cast each stored row straight to CodingTask,
// so iterations and maxIterations rode the fold ungraded
// while the drain loop bounds itself on maxIterations
// raw and the close summary prints both raw. Beside one
// clean task (iterations 1, maxIterations 3), a stored
// maxIterations of "abc", -100, and missing all read
// back raw and the drain bound ran ZERO iterations - a
// queued task would never progress and never error -
// and a stored iterations of "abc", -5, and 2.5 printed
// as the task's record. The readers now grade every
// record they return and a grade failure propagates
// plainly - a shape failure is not a store failure, so
// no coding-store-failed line is ledgered for it. The
// stored value never enters the error: it is a stored
// value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-coding-task-iterations-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task-1", actor: "sam", chatId: "chat-1", spec: "do the thing",
    title: "the thing", status: "done", iterations: 1, maxIterations: 3,
    createdAt: "2026-12-05T00:00:00.000Z", startedAt: null, finishedAt: null,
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

test("coding-task-iterations-shape: the grade dies named on every iteration count that is not a non-negative integer", () => {
  for (const bad of ["abc", "3", 2.5, -1, -100, NaN, Infinity, null, undefined, true, { n: 2 }, [2]]) {
    assert.throws(
      () => assertCodingTaskIterations(record({ iterations: bad }) as never),
      /Coding task iterations is not a non-negative integer/,
    );
    assert.throws(
      () => assertCodingTaskIterations(record({ maxIterations: bad }) as never),
      /Coding task maxIterations is not a non-negative integer/,
    );
  }
  // Iterations grades first when both fields are misshapen.
  assert.throws(
    () => assertCodingTaskIterations(record({ iterations: "x", maxIterations: "y" }) as never),
    /Coding task iterations is not a non-negative integer/,
  );
  for (const good of [0, 1, 3, 5, 999999]) {
    assert.doesNotThrow(() => assertCodingTaskIterations(record({ iterations: good, maxIterations: good }) as never));
  }
});

test("coding-task-iterations-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertCodingTaskIterations(record({ maxIterations: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("coding-task-iterations-shape: a poisoned bound fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ id: "task-2", maxIterations: "abc" })]);
    assert.throws(() => listCodingTasks(root), /Coding task maxIterations is not a non-negative integer/);
    // The grade runs outside the store-touch try: a
    // shape failure is not a store failure and ledgers
    // no coding-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "coding-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("coding-task-iterations-shape: a negative bound dies named at the single-task read instead of silently running zero iterations, and a clean registry reads back exactly", () => {
  const root = scratch();
  try {
    seedRecords(root, [record({ maxIterations: -100 })]);
    assert.throws(() => getCodingTask(root, "task-1"), /Coding task maxIterations is not a non-negative integer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRecords(clean, [record()]);
    const items = listCodingTasks(clean) as CodingTask[];
    assert.equal(items.length, 1);
    assert.equal(items[0].iterations, 1);
    assert.equal(items[0].maxIterations, 3);
    assert.equal(getCodingTask(clean, "task-1")?.maxIterations, 3);
    assert.equal(getCodingTask(clean, "no-such-task"), null);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "coding-store-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("coding-task-iterations-shape: a task in any status is graded too, and a torn row keeps its standing contract", () => {
  const root = scratch();
  try {
    // The grade runs over the whole registry read, before
    // any status filter: a blocked task's bound never
    // enters the drain, but its shape is still the
    // registry's truth.
    seedRecords(root, [record({ status: "blocked", iterations: "abc" })]);
    assert.throws(() => listCodingTasks(root), /Coding task iterations is not a non-negative integer/);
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
