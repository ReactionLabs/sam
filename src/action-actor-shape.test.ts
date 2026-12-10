import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  actionScorecardText, assertActionActor, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action actor grading (gap found 2026-12-10, hourly run
// 13:04 EST, proven in that run's research):
// rowToProposal passed the stored actor straight through,
// so actor rode the ONE approval gate's fold ungraded
// while actor IS the proposal's attribution (the proposal
// ledger line carries it, execution runs under it, the
// corrected re-proposal path re-proposes under it, and
// applyDecision's decider falls back to it). Beside one
// clean record, proposals stored with actor "", " ",
// "SAM", "Sam", "1abc", "-abc", "a b", " padded",
// "padded ", or a 65-character name all read back raw
// through listActions() unnamed. The fold now grades
// every row through assertActionActor beside the id and
// status grades: a string matching
// /^[a-z][a-z0-9._-]{0,63}$/ (proposeAction, the only
// creation writer, refuses any actor outside that
// pattern; "sam" matches it too; the artifacts / drafts
// / background / links profile precedent), and the grade
// rides the store's validation exemption, so no
// action-store-failed line is ledgered for it. The
// stored value never enters the error. The grade is
// shape only, never registry membership: a well-shaped
// unregistered actor still reads back exactly. This is
// the actions registry grading series' third field,
// after status and id.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-actor-shape-"));
}

function record(over: Partial<ActionProposal> = {}): ActionProposal {
  return {
    id: "4f6570c3-8ddd-48a2-8736-b031d87c7367", actor: "sam", kind: "note",
    title: "Save it", detail: "the detail",
    status: "pending", createdAt: "2026-12-10T18:00:00.000Z", decidedAt: null,
    result: null, chatId: null, supersedes: null, risk: null, decidedBy: null,
    ...over,
  };
}

/** Rewrite one stored actor the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonActor(root: string, id: string, toActor: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET actor=? WHERE id=?").run(toActor as string, id); }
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

test("action-actor-shape: the grade dies named on every actor outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [42, "", " ", "SAM", "Sam", "1abc", "-abc", "a b", " padded", "padded ", "a".repeat(65), null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionActor(record({ actor: bad as string })),
      /Action actor is not a valid action actor/,
    );
  }
  assert.doesNotThrow(() => assertActionActor(record()));
  assert.doesNotThrow(() => assertActionActor(record({ actor: "claudia" })));
  assert.doesNotThrow(() => assertActionActor(record({ actor: "second-shift_2.x" })));
  assert.throws(
    () => assertActionActor(record({ actor: " BAD ACTOR " })),
    (error: unknown) => error instanceof Error && !error.message.includes("BAD ACTOR"),
  );
});

test("action-actor-shape: a poisoned actor fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonActor(root, bad.id, "SAM");
    assert.throws(() => listActions(root), /Action actor is not a valid action actor/);
    assert.throws(() => actionScorecardText(root), /Action actor is not a valid action actor/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-actor-shape: a poisoned actor stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonActor(root, bad.id, "");
    assert.throws(() => findActionToDecide(root, clean.id), /Action actor is not a valid action actor/);
    await assert.rejects(decideAction(root, clean.id, true), /Action actor is not a valid action actor/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-actor-shape: a well-shaped unregistered actor reads back exactly, and a clean gate decides", async () => {
  const root = scratch();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Second card", detail: "the second proposal" });
    poisonActor(root, b.id, "pre-grade-actor");
    assert.deepEqual(listActions(root).map(x => x.actor).sort(), ["pre-grade-actor", "sam"]);
    assert.equal(findActionToDecide(root, a.id).id, a.id);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const decided = await decideAction(root, a.id, false);
    assert.equal(decided.status, "rejected");
    assert.equal(listActions(root).find(x => x.id === b.id)?.status, "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
