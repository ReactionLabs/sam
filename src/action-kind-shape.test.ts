import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  actionScorecardText, assertActionKind, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action kind grading (gap found 2026-12-10, hourly run
// 14:04 EST, proven in that run's research):
// rowToProposal cast the stored kind straight to
// ActionKind, so kind rode the ONE approval gate's fold
// ungraded while kind IS the proposal's executor routing
// (execute() dispatches on it, and a kind matching no
// branch falls through to the registry skill install).
// Beside one clean record, proposals stored with kind "",
// "NOTE", "Note", " note", "note ", "bogus", "git_push",
// "skill author", or 42 all read back raw through
// listActions() unnamed. The fold now grades every row
// through assertActionKind beside the id, actor, and
// status grades: a string that is exactly one of the
// twelve KINDS (proposeAction, the only creation writer,
// throws actionKindBlocker for any kind outside that
// exact vocabulary; the legacy migration defaults a
// missing kind to "note" but passes a present one
// through raw), and the grade rides the store's
// validation exemption, so no action-store-failed line
// is ledgered for it. The stored value never enters the
// error. This is the actions registry grading series'
// fourth field, after status, id, and actor.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-kind-shape-"));
}

function record(over: Partial<ActionProposal> = {}): ActionProposal {
  return {
    id: "4f6570c3-8ddd-48a2-8736-b031d87c7367", actor: "sam", kind: "note",
    title: "Save it", detail: "the detail",
    status: "pending", createdAt: "2026-12-10T19:00:00.000Z", decidedAt: null,
    result: null, chatId: null, supersedes: null, risk: null, decidedBy: null,
    ...over,
  };
}

/** Rewrite one stored kind the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonKind(root: string, id: string, toKind: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET kind=? WHERE id=?").run(toKind as string, id); }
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

test("action-kind-shape: the grade dies named on every kind outside the twelve-kind vocabulary, and never carries the stored value", () => {
  for (const bad of [42, "", " ", "NOTE", "Note", " note", "note ", "bogus", "git_push", "skill author", "GIT-PUSH", null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionKind(record({ kind: bad as ActionProposal["kind"] })),
      /Action kind is not a valid action kind/,
    );
  }
  for (const good of ["note", "law", "heartbeat", "say", "skill", "draft", "skill-author", "git-push", "engine", "spawn", "delegate", "pair"] as const) {
    assert.doesNotThrow(() => assertActionKind(record({ kind: good })));
  }
  assert.throws(
    () => assertActionKind(record({ kind: "bogus-kind" as ActionProposal["kind"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("bogus-kind"),
  );
});

test("action-kind-shape: a poisoned kind fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonKind(root, bad.id, "bogus");
    assert.throws(() => listActions(root), /Action kind is not a valid action kind/);
    assert.throws(() => actionScorecardText(root), /Action kind is not a valid action kind/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-kind-shape: a poisoned kind stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonKind(root, bad.id, "NOTE");
    assert.throws(() => findActionToDecide(root, clean.id), /Action kind is not a valid action kind/);
    await assert.rejects(decideAction(root, clean.id, true), /Action kind is not a valid action kind/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-kind-shape: every writer kind reads back exactly, and a clean gate decides", async () => {
  const root = scratch();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "law", title: "Second card", detail: "the second proposal" });
    assert.deepEqual(listActions(root).map(x => x.kind).sort(), ["law", "note"]);
    assert.equal(findActionToDecide(root, a.id).id, a.id);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const decided = await decideAction(root, a.id, false);
    assert.equal(decided.status, "rejected");
    assert.equal(listActions(root).find(x => x.id === b.id)?.status, "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
