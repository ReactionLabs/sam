import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskResult, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task result grading (gap found 2026-12-09,
// hourly run 08:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored result rode the fold
// ungraded beside the status, id, actor, chatId, title,
// prompt, createdAt, startedAt, and finishedAt grades
// while result IS the task's outcome text - the
// dashboard status payload and CLI background views
// carry it, and the owner reads a done or failed task
// by it. Beside one clean queued task, a task stored
// with result 42, a 301-char string, true, {}, [], 123.5,
// or absent all read back raw through getBackgroundTask
// unnamed. The fold now grades every parsed record
// through the writers' only stored shapes:
// queueBackgroundTask stamps result null at creation
// and the drain stamps a slice(0, 300) (the reply on
// done, the failure message on failed) or the fixed
// stale-recovery string, so a stored result is null or
// a string of length 0..300 (an empty reply slices to
// an empty string; no writer trims). The grade rides
// the store's validation exemption - a shape failure is
// not a store failure, so no background-store-failed
// line is ledgered for it. The stored value never
// enters the error: it is a shape fact only.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-result-shape-"));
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

/** Rewrite one stored result the way a pre-grade
 *  record or a hand edit of background.db leaves it. */
function poisonResult(root: string, id: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete task.result; else task.result = bad;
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

const BAD_RESULTS: unknown[] = [42, "x".repeat(301), true, {}, [], 123.5];

test("background-result-shape: the grade dies named on every result outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_RESULTS, undefined]) {
    assert.throws(
      () => assertBackgroundTaskResult(record({ result: bad }) as never),
      /Background task result is not a valid background task result/,
    );
  }
  assert.doesNotThrow(() => assertBackgroundTaskResult(record() as never));
  assert.doesNotThrow(() => assertBackgroundTaskResult(record({ result: null }) as never));
  assert.doesNotThrow(() => assertBackgroundTaskResult(record({ result: "" }) as never));
  assert.doesNotThrow(() => assertBackgroundTaskResult(record({ result: "the answer" }) as never));
  assert.doesNotThrow(() => assertBackgroundTaskResult(record({ result: "x".repeat(300) }) as never));
  assert.doesNotThrow(() => assertBackgroundTaskResult(record({ result: " padded reply " }) as never));
  assert.throws(
    () => assertBackgroundTaskResult(record({ result: { secret: "outcome-value" } }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("outcome-value"),
  );
});

test("background-result-shape: a poisoned result fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_RESULTS) {
    const root = scratch();
    try {
      const chatId = scratchChat(root);
      queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
      const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
      poisonResult(root, poisoned.id, bad);
      assert.throws(() => listBackgroundTasks(root), /Background task result is not a valid background task result/);
      assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task result is not a valid background task result/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("background-result-shape: an absent result fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonResult(root, poisoned.id, undefined, true);
    assert.throws(() => listBackgroundTasks(root), /Background task result is not a valid background task result/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task result is not a valid background task result/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-result-shape: a poisoned result stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonResult(root, poisoned.id, 42);
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task result is not a valid background task result/,
    );
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-result-shape: a poisoned result stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonResult(root, poisoned.id, "x".repeat(301));
    const before = storedCount(root);
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task result is not a valid background task result/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-result-shape: a clean queue reads back exactly, a queued task keeps its null result, and the drain stamps the sliced reply", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    assert.equal(task.result, null);
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].result, null);
    assert.equal(getBackgroundTask(root, task.id)?.result, null);
    const out = await drainBackgroundTasks(root, { runTurn: async () => "the deep answer" });
    assert.deepEqual(out.ran, [task.id]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
