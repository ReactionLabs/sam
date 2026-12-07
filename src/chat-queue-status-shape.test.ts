import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertQueueItemStatus, findQueueItemForResend, listChatQueue, resendFailedMessage,
  type QueueItem,
} from "./chat-queue.js";

// Chat queue item status grading (gap found
// 2026-12-06, hourly run 04:04 EST, proven in that
// run's research): rowToItem cast String(row.status)
// straight to QueueItemStatus, so status rode the fold
// ungraded while status IS the queue's classification -
// the drain and resumeChatQueues select only exactly
// "queued" in SQL, resendFailedMessage accepts only
// exactly "failed", and mergeQueueIntoMessages
// decorates bubbles by exact match. Beside one clean
// queued item, items stored with status "QUEUED", "42",
// and "FAILED" read back raw, resumeChatQueues never
// named the folded item's chat, and resendFailedMessage
// on the folded failed item died on "Only a failed
// message can be resent" - a false statement about a
// truly failed item. The fold now grades every row and
// a grade failure propagates plainly - a shape failure
// is not a store failure, so no chat-queue-failed line
// is ledgered for it. The stored value never enters
// the error: it is a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-chat-queue-status-shape-"));
}

function item(over: Partial<QueueItem> = {}): QueueItem {
  return {
    id: "item-1", chatId: "chat-1", content: "the words", source: "owner",
    status: "queued", createdAt: "2026-12-06T00:00:00.000Z", settledAt: null,
    messageId: null, ...over,
  };
}

/** Write rows straight into the queue store, the shape
 *  a pre-grade record or a hand edit leaves. */
function seedRows(root: string, rows: Array<{ id: string; chatId: string; status: string; settledAt?: string | null }>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "chat-queue.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS queue_items (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, content TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, settled_at TEXT, message_id TEXT);" +
      "CREATE TABLE IF NOT EXISTS turn_claims (chat_id TEXT PRIMARY KEY, token TEXT NOT NULL, claimed_at TEXT NOT NULL, cancel_requested INTEGER NOT NULL DEFAULT 0);");
    const ins = db.prepare("INSERT INTO queue_items (id, chat_id, content, source, status, created_at, settled_at, message_id) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)");
    for (const r of rows) ins.run(r.id, r.chatId, "the words", "owner", r.status, "2026-12-06T00:00:00.000Z", r.settledAt ?? null);
  } finally { db.close(); }
}

test("chat-queue-status-shape: the grade dies named on every status outside the vocabulary", () => {
  for (const bad of ["QUEUED", "Queued", "FAILED", "pending", "sent", "", 42, 0, null, undefined, true, { s: "queued" }, ["queued"]]) {
    assert.throws(
      () => assertQueueItemStatus(item({ status: bad as never })),
      /Queue item status is not a known queue status/,
    );
  }
  for (const good of ["queued", "folded", "steered", "dropped", "consumed", "failed", "cancelled"] as const) {
    assert.doesNotThrow(() => assertQueueItemStatus(item({ status: good })));
  }
});

test("chat-queue-status-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertQueueItemStatus(item({ status: "QUEUED-secret-value" as never })),
    (error: unknown) => error instanceof Error && !error.message.includes("QUEUED-secret-value"),
  );
});

test("chat-queue-status-shape: a folded queued item fails the chat read named, with no store-failure line", () => {
  const root = scratch();
  try {
    seedRows(root, [
      { id: "item-1", chatId: "chat-1", status: "queued" },
      { id: "item-2", chatId: "chat-1", status: "QUEUED" },
    ]);
    assert.throws(() => listChatQueue(root, "chat-1"), /Queue item status is not a known queue status/);
    assert.throws(() => findQueueItemForResend(root, "chat-1", "item-1"), /Queue item status is not a known queue status/);
    // The grade rides the store's validation exemption:
    // a shape failure is not a store failure and
    // ledgers no chat-queue-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "chat-queue-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat-queue-status-shape: a folded failed item dies named at the resend seam instead of the false refusal, and a clean registry reads back exactly", () => {
  const root = scratch();
  try {
    seedRows(root, [{ id: "item-1", chatId: "chat-1", status: "FAILED", settledAt: "2026-12-06T00:01:00.000Z" }]);
    assert.throws(() => resendFailedMessage(root, "chat-1", "item-1"), /Queue item status is not a known queue status/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "chat-queue-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRows(clean, [
      { id: "item-1", chatId: "chat-1", status: "queued" },
      { id: "item-2", chatId: "chat-1", status: "folded", settledAt: "2026-12-06T00:01:00.000Z" },
      { id: "item-3", chatId: "chat-1", status: "steered", settledAt: "2026-12-06T00:02:00.000Z" },
      { id: "item-4", chatId: "chat-1", status: "dropped", settledAt: "2026-12-06T00:03:00.000Z" },
      { id: "item-5", chatId: "chat-1", status: "consumed", settledAt: "2026-12-06T00:04:00.000Z" },
      { id: "item-6", chatId: "chat-1", status: "failed", settledAt: "2026-12-06T00:05:00.000Z" },
      { id: "item-7", chatId: "chat-1", status: "cancelled", settledAt: "2026-12-06T00:06:00.000Z" },
    ]);
    const items = listChatQueue(clean, "chat-1", 12);
    assert.equal(items.length, 7);
    assert.deepEqual(items.map(i => i.status), ["queued", "folded", "steered", "dropped", "consumed", "failed", "cancelled"]);
    // An exact failed item still resends as itself.
    const resent = resendFailedMessage(clean, "chat-1", "item-6");
    assert.equal(resent.status, "queued");
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "chat-queue-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("chat-queue-status-shape: a numeric stored status dies named at the fold", () => {
  const root = scratch();
  try {
    seedRows(root, [{ id: "item-1", chatId: "chat-1", status: "42" }]);
    assert.throws(() => listChatQueue(root, "chat-1"), /Queue item status is not a known queue status/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "chat-queue-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
