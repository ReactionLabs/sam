import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  actionScorecardText, assertActionChatId, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action chatId grading (gap found 2026-12-10, hourly run
// 20:04 EST, proven in that run's research):
// rowToProposal passed the stored chat_id straight through
// (?? null only), so chatId rode the ONE approval gate's
// fold ungraded while chatId IS the proposal's chat
// binding (delegate and engine execution report back into
// it, the heartbeat channel inheritance reads it, and the
// corrected re-proposal path re-proposes into it). Beside
// one clean record, proposals stored with chat_id "", " ",
// " padded", or "padded " read back raw through
// listActions() unnamed; rows with no chat legitimately
// carry null. The fold now grades every row through
// assertActionChatId beside the id, actor, kind, title,
// detail, createdAt, decidedAt, result, and status grades:
// null, or a non-empty string that is its own trim (the
// gated doors resolve a chat id through the chat registry
// before proposeAction, the own-tools door passes the
// turn's own chat id, and the legacy migration passes
// a.chatId ?? null through uncoerced), and the grade rides
// the store's validation exemption, so no
// action-store-failed line is ledgered for it. The grade
// is shape only, never registry membership and never a
// strict UUID ruling. The stored value never enters the
// error. This is the actions registry grading series'
// tenth field, after status, id, actor, kind, title,
// detail, createdAt, decidedAt, and result.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-chatid-shape-"));
}

function record(over: Partial<ActionProposal> = {}): ActionProposal {
  return {
    id: "4f6570c3-8ddd-48a2-8736-b031d87c7367", actor: "sam", kind: "note",
    title: "Save it", detail: "the detail",
    status: "pending", createdAt: "2026-12-10T21:00:00.000Z", decidedAt: null,
    result: null, chatId: null, supersedes: null, risk: null, decidedBy: null,
    ...over,
  };
}

/** Rewrite one stored chat_id the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonChatId(root: string, id: string, toChatId: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET chat_id=? WHERE id=?").run(toChatId as string, id); }
  finally { db.close(); }
}

function storedStatus(root: string, id: string): unknown {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try {
    const row = db.prepare("SELECT status FROM actions WHERE id=?").get(id) as { status: unknown } | undefined;
    return row?.status;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "action-store-failed" }).length;
}

test("action-chatid-shape: the grade dies named on every chatId that is neither null nor a non-empty trimmed string, and never carries the stored value", () => {
  for (const bad of ["", " ", " padded", "padded ", 42, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionChatId(record({ chatId: bad as ActionProposal["chatId"] })),
      /Action chatId is not a valid action chatId/,
    );
  }
  // Shape only: a well-formed id naming no live chat still
  // reads back, and no UUID shape is imposed.
  for (const good of [null, "5d363679-6e35-4e42-bf77-5e20794205be", "chat-1", "a"]) {
    assert.doesNotThrow(() => assertActionChatId(record({ chatId: good })));
  }
  assert.throws(
    () => assertActionChatId(record({ chatId: " padded" as unknown as ActionProposal["chatId"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("padded"),
  );
});

test("action-chatid-shape: a poisoned chatId fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonChatId(root, bad.id, "");
    assert.throws(() => listActions(root), /Action chatId is not a valid action chatId/);
    assert.throws(() => actionScorecardText(root), /Action chatId is not a valid action chatId/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-chatid-shape: a poisoned chatId stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonChatId(root, bad.id, " padded");
    assert.throws(() => findActionToDecide(root, clean.id), /Action chatId is not a valid action chatId/);
    await assert.rejects(decideAction(root, clean.id, true), /Action chatId is not a valid action chatId/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-chatid-shape: a clean gate reads null and real chat ids back exactly and decisions still stamp their outcome", async () => {
  const root = scratch();
  try {
    const chatId = "5d363679-6e35-4e42-bf77-5e20794205be";
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal", chatId });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Second card", detail: "the second proposal" });
    assert.deepEqual(listActions(root).map(x => x.chatId), [chatId, null]);
    assert.equal(findActionToDecide(root, a.id).chatId, chatId);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const rejected = await decideAction(root, a.id, false);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.chatId, chatId);
    const approved = await decideAction(root, b.id, true);
    assert.equal(approved.status, "done");
    assert.equal(approved.chatId, null);
    assert.equal(listActions(root).find(x => x.id === a.id)?.chatId, chatId);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
