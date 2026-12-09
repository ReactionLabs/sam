import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskActor, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task actor grading (gap found 2026-12-09,
// hourly run 00:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored actor rode the fold
// ungraded beside the status and id grades while actor
// IS the task's attribution - queueBackgroundTask
// ledgers its background-queued line under the actor,
// the drain runs the task's turn under the actor's
// profile, and the dashboard status payload and CLI
// background views carry it. Beside one clean queued
// task, a task stored with actor "../escape", "Sam",
// "SAM", "", "   ", " sam", "sam ", "a b", "-bad",
// "9bad", 42, null, true, {}, [], or absent all read
// back raw through listBackgroundTasks unnamed. The
// fold now grades every parsed record through the
// writer's own shape (queueBackgroundTask's actor
// pattern), and the grade rides the store's validation
// exemption - a shape failure is not a store failure,
// so no background-store-failed line is ledgered for
// it. The stored value never enters the error: it is
// the owner's record, not a shape fact. A well-formed
// actor naming no registered profile still reads back
// exactly: the grade is shape, not registry existence.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-actor-shape-"));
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

/** Rewrite one stored actor the way a pre-grade record
 *  or a hand edit of background.db leaves it. */
function poisonActor(root: string, id: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete task.actor; else task.actor = bad;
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

const BAD_ACTORS: unknown[] = ["../escape", "Sam", "SAM", "", "   ", " sam", "sam ", "a b", "-bad", "9bad", 42, null, true, {}, []];

test("background-actor-shape: the grade dies named on every actor outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_ACTORS, undefined]) {
    assert.throws(
      () => assertBackgroundTaskActor(record({ actor: bad }) as never),
      /Background task actor is not a valid background task actor/,
    );
  }
  assert.doesNotThrow(() => assertBackgroundTaskActor(record() as never));
  assert.doesNotThrow(() => assertBackgroundTaskActor(record({ actor: "second-shift" }) as never));
  assert.doesNotThrow(() => assertBackgroundTaskActor(record({ actor: "a".repeat(64) }) as never));
  assert.throws(() => assertBackgroundTaskActor(record({ actor: "a".repeat(65) }) as never),
    /Background task actor is not a valid background task actor/);
  assert.throws(
    () => assertBackgroundTaskActor(record({ actor: "../secret-actor-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-actor-value"),
  );
});

test("background-actor-shape: a poisoned actor fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_ACTORS) {
    const root = scratch();
    try {
      const chatId = scratchChat(root);
      queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
      const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
      poisonActor(root, poisoned.id, bad);
      assert.throws(() => listBackgroundTasks(root), /Background task actor is not a valid background task actor/);
      assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task actor is not a valid background task actor/);
      // The grade rides the store's validation exemption:
      // a shape failure is not a store failure and ledgers
      // no background-store-failed line.
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("background-actor-shape: an absent actor fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonActor(root, poisoned.id, undefined, true);
    assert.throws(() => listBackgroundTasks(root), /Background task actor is not a valid background task actor/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task actor is not a valid background task actor/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-actor-shape: a poisoned actor stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonActor(root, poisoned.id, "Sam");
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task actor is not a valid background task actor/,
    );
    // Before the grade the drain ran the clean task and
    // the poisoned one under its phantom actor; now
    // nothing runs and the clean task is still queued.
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-actor-shape: a poisoned actor stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonActor(root, poisoned.id, "");
    const before = storedCount(root);
    // The queue cap folds the whole registry through
    // listBackgroundTasks, so the grade fires before
    // the new task is inserted - the cap can no longer
    // fold past a misshapen row in silence.
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task actor is not a valid background task actor/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-actor-shape: a clean queue reads back exactly, a well-formed unknown actor keeps its read, and the queue drains to done", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].actor, "trading");
    assert.equal(getBackgroundTask(root, task.id)?.actor, "trading");
    // Shape, not registry existence: a well-formed actor
    // naming no registered profile (a profile removed
    // after the task was queued) reads back exactly.
    poisonActor(root, task.id, "removed-profile");
    assert.equal(getBackgroundTask(root, task.id)?.actor, "removed-profile");
    poisonActor(root, task.id, "trading");
    const out = await drainBackgroundTasks(root, { runTurn: async () => "the deep answer" });
    assert.deepEqual(out.ran, [task.id]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
