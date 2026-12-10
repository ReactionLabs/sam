import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  actionScorecardText, assertActionId, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action id grading (gap found 2026-12-10, hourly run
// 12:04 EST, proven in that run's research):
// rowToProposal passed the stored id straight through,
// so id rode the ONE approval gate's fold ungraded
// while id IS the proposal's key (decideAction and
// findActionToDecide address a card by it, the decision
// claims table keys on it, updateAction writes the row
// it names). Beside one clean record, proposals stored
// with id "", " ", " padded", or "padded " all read
// back raw through listActions() unnamed. The fold now
// grades every row through assertActionId beside the
// status grade: a string that is its own trim and at
// least one character (proposeAction, the only creation
// writer, stamps a randomUUID; the legacy migration
// requires a non-empty string id; the artifacts /
// drafts / background / channels UUID-id precedent -
// the key's usable shape, not a strict UUID ruling),
// and the grade rides the store's validation
// exemption, so no action-store-failed line is
// ledgered for it. The stored value never enters the
// error. This opens the actions registry grading
// series at its first field, after the census that
// found no zero-assert true registry remaining.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-id-shape-"));
}

function record(over: Partial<ActionProposal> = {}): ActionProposal {
  return {
    id: "4f6570c3-8ddd-48a2-8736-b031d87c7367", actor: "sam", kind: "note",
    title: "Save it", detail: "the detail",
    status: "pending", createdAt: "2026-12-10T17:00:00.000Z", decidedAt: null,
    result: null, chatId: null, supersedes: null, risk: null, decidedBy: null,
    ...over,
  };
}

/** Rewrite one stored id the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonId(root: string, fromId: string, toId: string): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET id=? WHERE id=?").run(toId, fromId); }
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

test("action-id-shape: the grade dies named on every id outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [42, "", " ", " padded", "padded ", null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionId(record({ id: bad as string })),
      /Action id is not a valid action id/,
    );
  }
  assert.doesNotThrow(() => assertActionId(record()));
  assert.doesNotThrow(() => assertActionId(record({ id: "pre-grade-key" })));
  assert.throws(
    () => assertActionId(record({ id: " 987654 " })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("action-id-shape: a poisoned id fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonId(root, bad.id, " padded");
    assert.throws(() => listActions(root), /Action id is not a valid action id/);
    assert.throws(() => actionScorecardText(root), /Action id is not a valid action id/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, " padded"), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-id-shape: a poisoned id stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonId(root, bad.id, "");
    assert.throws(() => findActionToDecide(root, clean.id), /Action id is not a valid action id/);
    await assert.rejects(decideAction(root, clean.id, true), /Action id is not a valid action id/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, ""), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-id-shape: a clean gate reads back exactly, counts exactly, and decides", async () => {
  const root = scratch();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Second card", detail: "the second proposal" });
    assert.deepEqual(listActions(root).map(x => x.id).sort(), [a.id, b.id].sort());
    assert.equal(findActionToDecide(root, a.id).id, a.id);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const decided = await decideAction(root, a.id, false);
    assert.equal(decided.status, "rejected");
    assert.equal(listActions(root).find(x => x.id === b.id)?.status, "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
