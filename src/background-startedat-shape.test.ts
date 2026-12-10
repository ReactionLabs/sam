import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskStartedAt, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task startedAt grading (gap found 2026-12-09,
// hourly run 06:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored startedAt rode the fold
// ungraded beside the status, id, actor, chatId, title,
// prompt, and createdAt grades while startedAt IS the
// task's start stamp - the drain's stale-running recovery
// computes now - Date.parse(startedAt) against
// STALE_RUNNING_MS, and the dashboard status payload and
// CLI background views carry it. Beside one clean queued
// task, a task stored with startedAt 42, "", "not-a-date",
// true, {}, [], 123.5, "2026-13-45T99:99:99.999Z", or
// absent all read back raw through getBackgroundTask
// unnamed. The fold now grades every parsed record
// through the writers' only stored shapes:
// queueBackgroundTask stamps startedAt null at creation
// and the drain stamps a new Date().toISOString() when a
// task starts running, so a stored startedAt is null or
// a string Date.parse reads to a finite time. The grade
// rides the store's validation exemption - a shape
// failure is not a store failure, so no
// background-store-failed line is ledgered for it. The
// stored value never enters the error: it is a shape
// fact only.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-startedat-shape-"));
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

/** Rewrite one stored startedAt the way a pre-grade
 *  record or a hand edit of background.db leaves it. */
function poisonStartedAt(root: string, id: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete task.startedAt; else task.startedAt = bad;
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

const BAD_STARTEDATS: unknown[] = [42, "", "not-a-date", true, {}, [], 123.5, "2026-13-45T99:99:99.999Z"];

test("background-startedat-shape: the grade dies named on every startedAt outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_STARTEDATS, undefined]) {
    assert.throws(
      () => assertBackgroundTaskStartedAt(record({ startedAt: bad }) as never),
      /Background task startedAt is not a valid timestamp/,
    );
  }
  assert.doesNotThrow(() => assertBackgroundTaskStartedAt(record() as never));
  assert.doesNotThrow(() => assertBackgroundTaskStartedAt(record({ startedAt: null }) as never));
  assert.doesNotThrow(() => assertBackgroundTaskStartedAt(record({ startedAt: new Date().toISOString() }) as never));
  assert.throws(
    () => assertBackgroundTaskStartedAt(record({ startedAt: "secret-stamp-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-stamp-value"),
  );
});

test("background-startedat-shape: a poisoned startedAt fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_STARTEDATS) {
    const root = scratch();
    try {
      const chatId = scratchChat(root);
      queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
      const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
      poisonStartedAt(root, poisoned.id, bad);
      assert.throws(() => listBackgroundTasks(root), /Background task startedAt is not a valid timestamp/);
      assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task startedAt is not a valid timestamp/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("background-startedat-shape: an absent startedAt fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonStartedAt(root, poisoned.id, undefined, true);
    assert.throws(() => listBackgroundTasks(root), /Background task startedAt is not a valid timestamp/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task startedAt is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-startedat-shape: a poisoned startedAt stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonStartedAt(root, poisoned.id, "not-a-date");
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task startedAt is not a valid timestamp/,
    );
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-startedat-shape: a poisoned startedAt stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonStartedAt(root, poisoned.id, 42);
    const before = storedCount(root);
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task startedAt is not a valid timestamp/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-startedat-shape: a clean queue reads back exactly, a queued task keeps its null stamp, and the drain stamps a real start time", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    assert.equal(task.startedAt, null);
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].startedAt, null);
    assert.equal(getBackgroundTask(root, task.id)?.startedAt, null);
    const out = await drainBackgroundTasks(root, { runTurn: async () => "the deep answer" });
    assert.deepEqual(out.ran, [task.id]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(typeof done.startedAt, "string");
    assert.ok(Number.isFinite(Date.parse(done.startedAt as string)));
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
