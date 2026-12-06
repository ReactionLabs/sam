import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskStatus, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task status grading (gap found 2026-12-05,
// hourly run 22:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored status rode the fold
// ungraded while status IS the queue's classification.
// Beside one clean queued task, a task stored with
// status "QUEUED" (the folded form) read back raw and
// the drain left it untouched with no error - a
// handed-off task waiting forever for a result that can
// now never land; status stored as 42 and as "pending"
// read back raw the same way; and the open count
// queueBackgroundTask's MAX_OPEN bound reads counted 0
// of the 3 non-done stored tasks. The fold now grades
// every parsed record, and the grade rides the store's
// validation exemption - a shape failure is not a store
// failure, so no background-store-failed line is
// ledgered for it. The stored value never enters the
// error: it is the owner's record, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-status-shape-"));
}

function scratchChat(root: string): string {
  const db = new ChatStore(root);
  try { return db.create("Desk", "trading").id; } finally { db.close(); }
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task-1", actor: "sam", chatId: "chat-1", title: "Deep dive", prompt: "do it",
    status: "queued", createdAt: "2026-12-05T00:00:00.000Z", startedAt: null,
    finishedAt: null, result: null,
    ...over,
  };
}

/** Rewrite one stored status the way a pre-grade record
 *  or a hand edit of background.db leaves it. */
function poisonStatus(root: string, id: string, status: unknown): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    task.status = status;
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

test("background-status-shape: the grade dies named on every status outside the vocabulary, and never carries the stored value", () => {
  for (const bad of ["QUEUED", "Done", "pending", "", " queued", 42, 0, null, undefined, true, { s: "queued" }, ["queued"]]) {
    assert.throws(
      () => assertBackgroundTaskStatus(record({ status: bad }) as never),
      /Background task status is not a known background status/,
    );
  }
  for (const good of ["queued", "running", "done", "failed"]) {
    assert.doesNotThrow(() => assertBackgroundTaskStatus(record({ status: good }) as never));
  }
  assert.throws(
    () => assertBackgroundTaskStatus(record({ status: "queued-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("queued-secret-value"),
  );
});

test("background-status-shape: a poisoned status fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonStatus(root, poisoned.id, "QUEUED");
    assert.throws(() => listBackgroundTasks(root), /Background task status is not a known background status/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task status is not a known background status/);
    // The grade rides the store's validation exemption:
    // a shape failure is not a store failure and ledgers
    // no background-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-status-shape: a poisoned status stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonStatus(root, poisoned.id, 42);
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task status is not a known background status/,
    );
    // Before the grade the drain ran the clean task and
    // silently stranded the poisoned one; now nothing
    // runs and the clean task is still queued, untouched.
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(storedStatus(root, poisoned.id), 42);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-status-shape: a poisoned status stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonStatus(root, poisoned.id, "pending");
    const before = storedCount(root);
    // The queue cap folds the whole registry through
    // listBackgroundTasks, so the grade fires before
    // the new task is inserted - the cap can no longer
    // understate itself past a misshapen row in silence.
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task status is not a known background status/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-status-shape: a clean queue reads back exactly and drains to done", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    assert.equal(task.status, "queued");
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].status, "queued");
    assert.equal(getBackgroundTask(root, task.id)?.status, "queued");
    assert.equal(getBackgroundTask(root, "no-such-task"), null);
    const out = await drainBackgroundTasks(root, { runTurn: async () => "the deep answer" });
    assert.deepEqual(out.ran, [task.id]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
