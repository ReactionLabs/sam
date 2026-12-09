import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskTitle, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task title grading (gap found 2026-12-09,
// hourly run 03:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored title rode the fold
// ungraded beside the status, id, actor, and chatId
// grades while title IS the task's human label - every
// background lifecycle ledger line carries it, the
// history scorecard folds distinct titles from those
// lines, and the failure post in the owner's chat
// names it. Beside one clean queued task, a task
// stored with title "", "   ", " padded", "padded ",
// 42, null, true, {}, [], a 121-char string, or absent
// all read back raw through listBackgroundTasks
// unnamed. The fold now grades every parsed record
// through queueBackgroundTask's writer shape EXACTLY:
// (title ?? "").trim().slice(0, 120) ||
// prompt.slice(0, 120) over a trimmed non-empty
// prompt - a string of length 1..120, no leading
// whitespace, and no trailing whitespace unless its
// length is exactly 120, because the slice can cut a
// trimmed source mid-run of spaces and the writer
// itself stores a 120-char title ending in a space on
// both branches (proven in the same research). A
// grade demanding a full own-trim would false-fail
// those real writer records. The grade rides the
// store's validation exemption - a shape failure is
// not a store failure, so no background-store-failed
// line is ledgered for it. The stored value never
// enters the error: it is the owner's words, not a
// shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-title-shape-"));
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

/** Rewrite one stored title the way a pre-grade record
 *  or a hand edit of background.db leaves it. */
function poisonTitle(root: string, id: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete task.title; else task.title = bad;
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

const BAD_TITLES: unknown[] = ["", "   ", " padded", "padded ", 42, null, true, {}, [], "x".repeat(121)];

test("background-title-shape: the grade dies named on every title outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_TITLES, undefined]) {
    assert.throws(
      () => assertBackgroundTaskTitle(record({ title: bad }) as never),
      /Background task title is not a valid background task title/,
    );
  }
  assert.doesNotThrow(() => assertBackgroundTaskTitle(record() as never));
  assert.doesNotThrow(() => assertBackgroundTaskTitle(record({ title: "x".repeat(120) }) as never));
  // The slice-boundary shape the writer itself stores:
  // 120 chars ending in a space passes; the same title
  // one char shorter dies on its trailing space.
  assert.doesNotThrow(() => assertBackgroundTaskTitle(record({ title: "a".repeat(119) + " " }) as never));
  assert.throws(
    () => assertBackgroundTaskTitle(record({ title: "a".repeat(118) + " " }) as never),
    /Background task title is not a valid background task title/,
  );
  assert.throws(
    () => assertBackgroundTaskTitle(record({ title: " secret-title-value " }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-title-value"),
  );
});

test("background-title-shape: a poisoned title fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_TITLES) {
    const root = scratch();
    try {
      const chatId = scratchChat(root);
      queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
      const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
      poisonTitle(root, poisoned.id, bad);
      assert.throws(() => listBackgroundTasks(root), /Background task title is not a valid background task title/);
      assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task title is not a valid background task title/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("background-title-shape: an absent title fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonTitle(root, poisoned.id, undefined, true);
    assert.throws(() => listBackgroundTasks(root), /Background task title is not a valid background task title/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task title is not a valid background task title/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-title-shape: a poisoned title stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonTitle(root, poisoned.id, "");
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task title is not a valid background task title/,
    );
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-title-shape: a poisoned title stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonTitle(root, poisoned.id, " padded");
    const before = storedCount(root);
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task title is not a valid background task title/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-title-shape: a clean queue reads back exactly, the writer's own slice-boundary titles keep their read, and the queue drains to done", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].title, "Deep dive");
    assert.equal(getBackgroundTask(root, task.id)?.title, "Deep dive");
    // The writer's own boundary products read back
    // exactly: an explicit title whose slice lands on a
    // space, and a prompt fallback cut the same way.
    const edged = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "edge task", title: "a".repeat(119) + " " + "bbb" });
    assert.equal(edged.title.length, 120);
    assert.ok(edged.title.endsWith(" "));
    assert.equal(getBackgroundTask(root, edged.id)?.title, edged.title);
    const fallback = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "b".repeat(119) + " " + "ccc and more prompt text here" });
    assert.equal(fallback.title.length, 120);
    assert.ok(fallback.title.endsWith(" "));
    assert.equal(getBackgroundTask(root, fallback.id)?.title, fallback.title);
    const seen: string[] = [];
    const out = await drainBackgroundTasks(root, { runTurn: async (id: string) => { seen.push(id); return "the deep answer"; } });
    assert.deepEqual(out.ran, [task.id, edged.id, fallback.id]);
    assert.deepEqual(seen, [chatId, chatId, chatId]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
