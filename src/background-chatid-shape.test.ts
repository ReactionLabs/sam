import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskChatId, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task chatId grading (gap found 2026-12-09,
// hourly run 01:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored chatId rode the fold
// ungraded beside the status, id, and actor grades while
// chatId IS the task's chat binding - the drain runs the
// task's turn in that chat, a failure posts back into
// that chat, and the CLI background list --chat filter
// matches on it. Beside one clean queued task, a task
// stored with chatId "", "   ", " padded", "padded ", 42,
// null, true, {}, [], or absent all read back raw through
// listBackgroundTasks unnamed. The fold now grades every
// parsed record through the writers' own shape (a
// non-empty string that is its own trim - the
// door-session chatId grade's shape), and the grade
// rides the store's validation exemption - a shape
// failure is not a store failure, so no
// background-store-failed line is ledgered for it. The
// stored value never enters the error: it is the owner's
// record, not a shape fact. A well-formed chatId naming
// no live chat still reads back exactly: the grade is
// shape, not registry existence.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-chatid-shape-"));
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

/** Rewrite one stored chatId the way a pre-grade record
 *  or a hand edit of background.db leaves it. */
function poisonChatId(root: string, id: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete task.chatId; else task.chatId = bad;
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

const BAD_CHAT_IDS: unknown[] = ["", "   ", " padded", "padded ", 42, null, true, {}, []];

test("background-chatid-shape: the grade dies named on every chatId outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_CHAT_IDS, undefined]) {
    assert.throws(
      () => assertBackgroundTaskChatId(record({ chatId: bad }) as never),
      /Background task chatId is not a valid background task chatId/,
    );
  }
  assert.doesNotThrow(() => assertBackgroundTaskChatId(record() as never));
  assert.doesNotThrow(() => assertBackgroundTaskChatId(record({ chatId: "399c3e40-9365-4375-8790-baf40faae244" }) as never));
  assert.throws(
    () => assertBackgroundTaskChatId(record({ chatId: " secret-chat-value " }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-chat-value"),
  );
});

test("background-chatid-shape: a poisoned chatId fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_CHAT_IDS) {
    const root = scratch();
    try {
      const chatId = scratchChat(root);
      queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
      const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
      poisonChatId(root, poisoned.id, bad);
      assert.throws(() => listBackgroundTasks(root), /Background task chatId is not a valid background task chatId/);
      assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task chatId is not a valid background task chatId/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("background-chatid-shape: an absent chatId fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonChatId(root, poisoned.id, undefined, true);
    assert.throws(() => listBackgroundTasks(root), /Background task chatId is not a valid background task chatId/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task chatId is not a valid background task chatId/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-chatid-shape: a poisoned chatId stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonChatId(root, poisoned.id, "");
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task chatId is not a valid background task chatId/,
    );
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-chatid-shape: a poisoned chatId stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonChatId(root, poisoned.id, " padded");
    const before = storedCount(root);
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task chatId is not a valid background task chatId/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-chatid-shape: a clean queue reads back exactly, a well-formed unknown chatId keeps its read, and the queue drains to done", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, chatId);
    assert.equal(getBackgroundTask(root, task.id)?.chatId, chatId);
    // Shape, not registry existence: a well-formed chatId
    // naming no live chat (a chat removed after the task
    // was queued) reads back exactly.
    poisonChatId(root, task.id, "removed-chat");
    assert.equal(getBackgroundTask(root, task.id)?.chatId, "removed-chat");
    poisonChatId(root, task.id, chatId);
    const seen: string[] = [];
    const out = await drainBackgroundTasks(root, { runTurn: async (id: string) => { seen.push(id); return "the deep answer"; } });
    assert.deepEqual(out.ran, [task.id]);
    assert.deepEqual(seen, [chatId]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
