import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  actionScorecardText, assertActionCreatedAt, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action createdAt grading (gap found 2026-12-10, hourly run
// 17:04 EST, proven in that run's research):
// rowToProposal passed the stored created_at straight through,
// so createdAt rode the ONE approval gate's fold ungraded
// while createdAt IS the proposal's birth stamp (the gate
// surfaces order and age cards by it, and every consumer that
// Date.parses it downstream inherits whatever string the store
// holds). Beside one clean record, proposals stored with
// created_at "", "not-a-date", "2026-13-45T99:99:99Z",
// "yesterday", or 42 (stored "42.0") all read back raw through
// listActions() unnamed. The fold now grades every row through
// assertActionCreatedAt beside the id, actor, kind, title,
// detail, and status grades: a string Date.parse reads to a
// finite number (proposeAction, the only creation writer,
// stamps new Date().toISOString(); the legacy migration
// coerces with String(a.createdAt ?? "")), and the grade rides
// the store's validation exemption, so no action-store-failed
// line is ledgered for it. The stored value never enters the
// error. This is the actions registry grading series' seventh
// field, after status, id, actor, kind, title, and detail.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-createdat-shape-"));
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

/** Rewrite one stored created_at the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonCreatedAt(root: string, id: string, toCreatedAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET created_at=? WHERE id=?").run(toCreatedAt as string, id); }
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

test("action-createdat-shape: the grade dies named on every createdAt Date.parse cannot read, and never carries the stored value", () => {
  for (const bad of [42, "", "not-a-date", "2026-13-45T99:99:99Z", "yesterday", null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionCreatedAt(record({ createdAt: bad as ActionProposal["createdAt"] })),
      /Action createdAt is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-10T21:00:00.000Z", "2026-11-09T03:43:40.422Z"]) {
    assert.doesNotThrow(() => assertActionCreatedAt(record({ createdAt: good })));
  }
  assert.throws(
    () => assertActionCreatedAt(record({ createdAt: "bogus-stamp-value" })),
    (error: unknown) => error instanceof Error && !error.message.includes("bogus-stamp-value"),
  );
});

test("action-createdat-shape: a poisoned createdAt fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonCreatedAt(root, bad.id, "not-a-date");
    assert.throws(() => listActions(root), /Action createdAt is not a valid timestamp/);
    assert.throws(() => actionScorecardText(root), /Action createdAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-createdat-shape: a poisoned createdAt stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonCreatedAt(root, bad.id, "");
    assert.throws(() => findActionToDecide(root, clean.id), /Action createdAt is not a valid timestamp/);
    await assert.rejects(decideAction(root, clean.id, true), /Action createdAt is not a valid timestamp/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-createdat-shape: a clean gate reads back exactly and decides", async () => {
  const root = scratch();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Second card", detail: "the second proposal" });
    assert.deepEqual(listActions(root).map(x => x.createdAt).sort(), [a.createdAt, b.createdAt].sort());
    assert.equal(findActionToDecide(root, a.id).id, a.id);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const decided = await decideAction(root, a.id, false);
    assert.equal(decided.status, "rejected");
    assert.equal(listActions(root).find(x => x.id === b.id)?.status, "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
