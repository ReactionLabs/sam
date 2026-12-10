import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  actionScorecardText, assertActionTitle, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action title grading (gap found 2026-12-10, hourly run
// 15:04 EST, proven in that run's research):
// rowToProposal passed the stored title straight through,
// so title rode the ONE approval gate's fold ungraded
// while title IS the proposal's face (the owner decides
// a card by it, the decision ledger lines carry it, the
// never-list scans it at decision time, and the corrected
// re-proposal re-proposes under it). Beside one clean
// record, proposals stored with title "", " ", " padded",
// "padded ", a 201-character title, or 42 all read back
// raw through listActions() unnamed. The fold now grades
// every row through assertActionTitle beside the id,
// actor, kind, and status grades: a string that is its
// own trim and 1 to 200 characters (proposeAction, the
// only creation writer, trims the title and refuses an
// empty title or one over 200 chars; the legacy migration
// coerces with String(a.title ?? "")), and the grade
// rides the store's validation exemption, so no
// action-store-failed line is ledgered for it. The stored
// value never enters the error. This is the actions
// registry grading series' fifth field, after status, id,
// actor, and kind.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-title-shape-"));
}

function record(over: Partial<ActionProposal> = {}): ActionProposal {
  return {
    id: "4f6570c3-8ddd-48a2-8736-b031d87c7367", actor: "sam", kind: "note",
    title: "Save it", detail: "the detail",
    status: "pending", createdAt: "2026-12-10T20:00:00.000Z", decidedAt: null,
    result: null, chatId: null, supersedes: null, risk: null, decidedBy: null,
    ...over,
  };
}

/** Rewrite one stored title the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonTitle(root: string, id: string, toTitle: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET title=? WHERE id=?").run(toTitle as string, id); }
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

test("action-title-shape: the grade dies named on every title outside the writers' trimmed 1-to-200 shape, and never carries the stored value", () => {
  for (const bad of [42, "", " ", " padded", "padded ", "x".repeat(201), null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionTitle(record({ title: bad as ActionProposal["title"] })),
      /Action title is not a valid action title/,
    );
  }
  for (const good of ["Save it", "x", "x".repeat(200), "A title with  internal  spaces"]) {
    assert.doesNotThrow(() => assertActionTitle(record({ title: good })));
  }
  assert.throws(
    () => assertActionTitle(record({ title: "bogus-title-value" + "x".repeat(200) })),
    (error: unknown) => error instanceof Error && !error.message.includes("bogus-title-value"),
  );
});

test("action-title-shape: a poisoned title fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonTitle(root, bad.id, "");
    assert.throws(() => listActions(root), /Action title is not a valid action title/);
    assert.throws(() => actionScorecardText(root), /Action title is not a valid action title/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-title-shape: a poisoned title stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonTitle(root, bad.id, " padded");
    assert.throws(() => findActionToDecide(root, clean.id), /Action title is not a valid action title/);
    await assert.rejects(decideAction(root, clean.id, true), /Action title is not a valid action title/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-title-shape: a clean gate reads back exactly and decides, including a 200-character title", async () => {
  const root = scratch();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "law", title: "x".repeat(200), detail: "the second proposal" });
    assert.deepEqual(listActions(root).map(x => x.title).sort(), ["First card", "x".repeat(200)].sort());
    assert.equal(findActionToDecide(root, a.id).id, a.id);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const decided = await decideAction(root, a.id, false);
    assert.equal(decided.status, "rejected");
    assert.equal(listActions(root).find(x => x.id === b.id)?.status, "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
