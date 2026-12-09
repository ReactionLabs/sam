import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskId, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task id grading (gap found 2026-12-08,
// hourly run 23:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored id rode the fold ungraded
// beside the status grade while id IS the task key -
// the store primary key, the handle getBackgroundTask
// addresses a task by, and the value updateTaskRow
// writes against (UPDATE ... WHERE id = item.id rides
// the DATA id, so a misshapen data id claims a key that
// is not the key of the row that holds it and its
// transitions silently match no row). Beside one clean
// queued task, a task stored with id 42, "", "   ",
// " padded", "padded ", null, true, {}, [], or absent
// all read back raw through listBackgroundTasks
// unnamed. The fold now grades every parsed record,
// and the grade rides the store's validation
// exemption - a shape failure is not a store failure,
// so no background-store-failed line is ledgered for
// it. The stored value never enters the error: it is
// the owner's record, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-id-shape-"));
}

function scratchChat(root: string): string {
  const db = new ChatStore(root);
  try { return db.create("Desk", "trading").id; } finally { db.close(); }
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task-1", actor: "sam", chatId: "chat-1", title: "Deep dive", prompt: "do it",
    status: "queued", createdAt: "2026-12-08T00:00:00.000Z", startedAt: null,
    finishedAt: null, result: null,
    ...over,
  };
}

/** Rewrite one stored id the way a pre-grade record
 *  or a hand edit of background.db leaves it. The row
 *  stays keyed by its column id; only the data id is
 *  poisoned, so a misshapen data id claims a key that
 *  is not the key of the row that holds it. */
function poisonId(root: string, id: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete task.id; else task.id = bad;
    db.prepare("UPDATE background_tasks SET data=? WHERE id=?").run(JSON.stringify(task), id);
  } finally { db.close(); }
}

function storedStatus(root: string, id: string): unknown {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    return (JSON.parse(row.data) as { status: unknown }).status;
  } finally { db.close(); }
}

function storedCount(root: string): number {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try { return (db.prepare("SELECT COUNT(*) AS n FROM background_tasks").get() as { n: number }).n; }
  finally { db.close(); }
}

const BAD_IDS: unknown[] = [42, "", "   ", " padded", "padded ", null, true, {}, []];

test("background-id-shape: the grade dies named on every id that is not a trimmed non-empty string, and never carries the stored value", () => {
  for (const bad of [...BAD_IDS, undefined]) {
    assert.throws(
      () => assertBackgroundTaskId(record({ id: bad }) as never),
      /Background task id is not a valid background task id/,
    );
  }
  assert.doesNotThrow(() => assertBackgroundTaskId(record() as never));
  assert.doesNotThrow(() => assertBackgroundTaskId(record({ id: "a" }) as never));
  assert.throws(
    () => assertBackgroundTaskId(record({ id: " padded-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("padded-secret-value"),
  );
});

test("background-id-shape: a poisoned id fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_IDS) {
    const root = scratch();
    try {
      const chatId = scratchChat(root);
      queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
      const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
      poisonId(root, poisoned.id, bad);
      assert.throws(() => listBackgroundTasks(root), /Background task id is not a valid background task id/);
      assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task id is not a valid background task id/);
      // The grade rides the store's validation exemption:
      // a shape failure is not a store failure and ledgers
      // no background-store-failed line.
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("background-id-shape: an absent id fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonId(root, poisoned.id, undefined, true);
    assert.throws(() => listBackgroundTasks(root), /Background task id is not a valid background task id/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task id is not a valid background task id/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-id-shape: a poisoned id stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonId(root, poisoned.id, 42);
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task id is not a valid background task id/,
    );
    // Before the grade the drain ran the clean task and
    // silently stranded the poisoned one; now nothing
    // runs and the clean task is still queued, untouched.
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-id-shape: a poisoned id stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonId(root, poisoned.id, "");
    const before = storedCount(root);
    // The queue cap folds the whole registry through
    // listBackgroundTasks, so the grade fires before
    // the new task is inserted - the cap can no longer
    // fold past a misshapen row in silence.
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task id is not a valid background task id/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-id-shape: a clean queue reads back exactly and drains to done", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, task.id);
    assert.equal(getBackgroundTask(root, task.id)?.id, task.id);
    assert.equal(getBackgroundTask(root, "no-such-task"), null);
    const out = await drainBackgroundTasks(root, { runTurn: async () => "the deep answer" });
    assert.deepEqual(out.ran, [task.id]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
