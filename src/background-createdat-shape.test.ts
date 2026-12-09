import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskCreatedAt, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task createdAt grading (gap found 2026-12-09,
// hourly run 05:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored createdAt rode the fold
// ungraded beside the status, id, actor, chatId, title,
// and prompt grades while createdAt IS the task's
// creation stamp - the dashboard status payload and CLI
// background views carry it, and readers sort and age
// tasks on it. Beside one clean queued task, a task
// stored with createdAt 42, "", "not-a-date", null,
// true, {}, [], "2026-13-45T99:99:99.999Z", or absent
// all read back raw through getBackgroundTask unnamed.
// The fold now grades every parsed record through the
// writers' only stored shape (the drafts / bindings
// createdAt precedent): queueBackgroundTask stamps a
// new Date().toISOString() at creation - a string
// Date.parse reads to a finite time. The grade rides
// the store's validation exemption - a shape failure is
// not a store failure, so no background-store-failed
// line is ledgered for it. The stored value never
// enters the error: it is a shape fact only.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-createdat-shape-"));
}

function scratchChat(root: string): string {
  const db = new ChatStore(root);
  try { return db.create("Desk", "trading").id; } finally { db.close(); }
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task-1", actor: "sam", chatId: "chat-1", title: "Deep dive", prompt: "do it",
    status: "queued", createdAt: "2026-12-09T00:00:00.000Z", startedAt: null,
    finishedAt: null, result: null,
    ...over,
  };
}

/** Rewrite one stored createdAt the way a pre-grade
 *  record or a hand edit of background.db leaves it. */
function poisonCreatedAt(root: string, id: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete task.createdAt; else task.createdAt = bad;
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

const BAD_CREATEDATS: unknown[] = [42, "", "not-a-date", null, true, {}, [], "2026-13-45T99:99:99.999Z"];

test("background-createdat-shape: the grade dies named on every createdAt outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_CREATEDATS, undefined]) {
    assert.throws(
      () => assertBackgroundTaskCreatedAt(record({ createdAt: bad }) as never),
      /Background task createdAt is not a valid timestamp/,
    );
  }
  assert.doesNotThrow(() => assertBackgroundTaskCreatedAt(record() as never));
  assert.doesNotThrow(() => assertBackgroundTaskCreatedAt(record({ createdAt: new Date().toISOString() }) as never));
  assert.throws(
    () => assertBackgroundTaskCreatedAt(record({ createdAt: "secret-stamp-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-stamp-value"),
  );
});

test("background-createdat-shape: a poisoned createdAt fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_CREATEDATS) {
    const root = scratch();
    try {
      const chatId = scratchChat(root);
      queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
      const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
      poisonCreatedAt(root, poisoned.id, bad);
      assert.throws(() => listBackgroundTasks(root), /Background task createdAt is not a valid timestamp/);
      assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task createdAt is not a valid timestamp/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("background-createdat-shape: an absent createdAt fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonCreatedAt(root, poisoned.id, undefined, true);
    assert.throws(() => listBackgroundTasks(root), /Background task createdAt is not a valid timestamp/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task createdAt is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-createdat-shape: a poisoned createdAt stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonCreatedAt(root, poisoned.id, "not-a-date");
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task createdAt is not a valid timestamp/,
    );
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-createdat-shape: a poisoned createdAt stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonCreatedAt(root, poisoned.id, 42);
    const before = storedCount(root);
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task createdAt is not a valid timestamp/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-createdat-shape: a clean queue reads back exactly, the writer's own stamp keeps its read, and the queue drains to done", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    assert.ok(Number.isFinite(Date.parse(task.createdAt)));
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].createdAt, task.createdAt);
    assert.equal(getBackgroundTask(root, task.id)?.createdAt, task.createdAt);
    const out = await drainBackgroundTasks(root, { runTurn: async () => "the deep answer" });
    assert.deepEqual(out.ran, [task.id]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(done.createdAt, task.createdAt);
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
