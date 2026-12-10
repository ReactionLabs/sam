import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import {
  assertBackgroundTaskPrompt, drainBackgroundTasks, getBackgroundTask,
  listBackgroundTasks, queueBackgroundTask, type BackgroundTask,
} from "./background.js";

// Background task prompt grading (gap found 2026-12-09,
// hourly run 04:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// BackgroundTask, so a stored prompt rode the fold
// ungraded beside the status, id, actor, chatId, and
// title grades while prompt IS the task itself - the
// drain runs the task's turn on exactly this text.
// Beside one clean queued task, a task stored with
// prompt "", "   ", " padded", "padded ", 42, null,
// true, {}, [], a 4001-char string, or absent all read
// back raw through listBackgroundTasks unnamed. The
// fold now grades every parsed record through
// queueBackgroundTask's writer shape EXACTLY: the
// writer stores (input.prompt ?? "").trim() and
// refuses empty or over 4000 chars - a string of
// length 1..4000 that is its own trim. The grade rides
// the store's validation exemption - a shape failure
// is not a store failure, so no
// background-store-failed line is ledgered for it. The
// stored value never enters the error: it is the
// owner's words, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-background-prompt-shape-"));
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

/** Rewrite one stored prompt the way a pre-grade record
 *  or a hand edit of background.db leaves it. */
function poisonPrompt(root: string, id: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "background.db"));
  try {
    const row = db.prepare("SELECT data FROM background_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete task.prompt; else task.prompt = bad;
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

const BAD_PROMPTS: unknown[] = ["", "   ", " padded", "padded ", 42, null, true, {}, [], "x".repeat(4001)];

test("background-prompt-shape: the grade dies named on every prompt outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_PROMPTS, undefined]) {
    assert.throws(
      () => assertBackgroundTaskPrompt(record({ prompt: bad }) as never),
      /Background task prompt is not a valid background task prompt/,
    );
  }
  assert.doesNotThrow(() => assertBackgroundTaskPrompt(record() as never));
  assert.doesNotThrow(() => assertBackgroundTaskPrompt(record({ prompt: "x".repeat(4000) }) as never));
  assert.doesNotThrow(() => assertBackgroundTaskPrompt(record({ prompt: "multi word prompt with spaces" }) as never));
  assert.throws(
    () => assertBackgroundTaskPrompt(record({ prompt: " secret-prompt-value " }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-prompt-value"),
  );
});

test("background-prompt-shape: a poisoned prompt fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_PROMPTS) {
    const root = scratch();
    try {
      const chatId = scratchChat(root);
      queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
      const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
      poisonPrompt(root, poisoned.id, bad);
      assert.throws(() => listBackgroundTasks(root), /Background task prompt is not a valid background task prompt/);
      assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task prompt is not a valid background task prompt/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("background-prompt-shape: an absent prompt fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonPrompt(root, poisoned.id, undefined, true);
    assert.throws(() => listBackgroundTasks(root), /Background task prompt is not a valid background task prompt/);
    assert.throws(() => getBackgroundTask(root, poisoned.id), /Background task prompt is not a valid background task prompt/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-prompt-shape: a poisoned prompt stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const clean = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "clean task" });
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonPrompt(root, poisoned.id, "");
    let runs = 0;
    await assert.rejects(
      drainBackgroundTasks(root, { runTurn: async () => { runs += 1; return "reply"; } }),
      /Background task prompt is not a valid background task prompt/,
    );
    assert.equal(runs, 0);
    assert.equal(storedStatus(root, clean.id), "queued");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-prompt-shape: a poisoned prompt stops the queue door named and inserts nothing", () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const poisoned = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "poisoned task" });
    poisonPrompt(root, poisoned.id, " padded");
    const before = storedCount(root);
    assert.throws(
      () => queueBackgroundTask(root, { actor: "trading", chatId, prompt: "another task" }),
      /Background task prompt is not a valid background task prompt/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background-prompt-shape: a clean queue reads back exactly, the writer's own boundary prompt keeps its read, and the queue drains to done on the stored prompt", async () => {
  const root = scratch();
  try {
    const chatId = scratchChat(root);
    const task = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "deep dive please", title: "Deep dive" });
    const listed = listBackgroundTasks(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].prompt, "deep dive please");
    assert.equal(getBackgroundTask(root, task.id)?.prompt, "deep dive please");
    // The writer's own boundary product reads back
    // exactly: a prompt at the 4000-char cap.
    const capped = queueBackgroundTask(root, { actor: "trading", chatId, prompt: "y".repeat(4000) });
    assert.equal(capped.prompt.length, 4000);
    assert.equal(getBackgroundTask(root, capped.id)?.prompt, capped.prompt);
    const seen: string[] = [];
    const out = await drainBackgroundTasks(root, { runTurn: async (_id: string, content: string) => { seen.push(content); return "the deep answer"; } });
    assert.deepEqual(out.ran, [task.id, capped.id]);
    assert.deepEqual(seen, ["deep dive please", "y".repeat(4000)]);
    const done = getBackgroundTask(root, task.id) as BackgroundTask;
    assert.equal(done.status, "done");
    assert.equal(done.result, "the deep answer");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "background-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
