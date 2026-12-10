import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  actionScorecardText, assertActionDetail, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action detail grading (gap found 2026-12-10, hourly run
// 16:04 EST, proven in that run's research):
// rowToProposal passed the stored detail straight through,
// so detail rode the ONE approval gate's fold ungraded
// while detail IS the proposal's substance (the executors
// dispatch on it, the never-list scans it at decision time,
// and the gate surfaces print it as the card's body). Beside
// one clean record, proposals stored with detail "", " ",
// " padded", "padded ", or a 4,001-character detail all read
// back raw through listActions() unnamed. The fold now grades
// every row through assertActionDetail beside the id, actor,
// kind, title, and status grades: a string that is its own
// trim and 1 to 4,000 characters (proposeAction, the only
// creation writer, trims the detail and refuses an empty
// detail or one over 4,000 chars; the legacy migration coerces
// with String(a.detail ?? "")), and the grade rides the
// store's validation exemption, so no action-store-failed
// line is ledgered for it. The stored value never enters the
// error. This is the actions registry grading series' sixth
// field, after status, id, actor, kind, and title.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-detail-shape-"));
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

/** Rewrite one stored detail the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonDetail(root: string, id: string, toDetail: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET detail=? WHERE id=?").run(toDetail as string, id); }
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

test("action-detail-shape: the grade dies named on every detail outside the writers' trimmed 1-to-4000 shape, and never carries the stored value", () => {
  for (const bad of [42, "", " ", " padded", "padded ", "x".repeat(4001), null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionDetail(record({ detail: bad as ActionProposal["detail"] })),
      /Action detail is not a valid action detail/,
    );
  }
  for (const good of ["the detail", "x", "x".repeat(4000), "A detail with  internal  spaces"]) {
    assert.doesNotThrow(() => assertActionDetail(record({ detail: good })));
  }
  assert.throws(
    () => assertActionDetail(record({ detail: "bogus-detail-value" + "x".repeat(4000) })),
    (error: unknown) => error instanceof Error && !error.message.includes("bogus-detail-value"),
  );
});

test("action-detail-shape: a poisoned detail fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonDetail(root, bad.id, "");
    assert.throws(() => listActions(root), /Action detail is not a valid action detail/);
    assert.throws(() => actionScorecardText(root), /Action detail is not a valid action detail/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-detail-shape: a poisoned detail stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonDetail(root, bad.id, " padded");
    assert.throws(() => findActionToDecide(root, clean.id), /Action detail is not a valid action detail/);
    await assert.rejects(decideAction(root, clean.id, true), /Action detail is not a valid action detail/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-detail-shape: a clean gate reads back exactly and decides, including a 4000-character detail", async () => {
  const root = scratch();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Second card", detail: "x".repeat(4000) });
    assert.deepEqual(listActions(root).map(x => x.detail).sort(), ["the first proposal", "x".repeat(4000)].sort());
    assert.equal(findActionToDecide(root, a.id).id, a.id);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const decided = await decideAction(root, a.id, false);
    assert.equal(decided.status, "rejected");
    assert.equal(listActions(root).find(x => x.id === b.id)?.status, "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
