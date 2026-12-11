import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  actionScorecardText, assertActionResult, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action result grading (gap found 2026-12-10, hourly run
// 19:04 EST, proven in that run's research):
// rowToProposal passed the stored result straight through
// (?? null only), so result rode the ONE approval gate's
// fold ungraded while result IS the proposal's outcome
// text (the executor's summary on done, the failure
// reason on failed, the rejection line on rejected; the
// approved / failed ledger lines carry it, and the
// corrected re-proposal path appends to it). Beside one
// clean record, a proposal stored with result "" read
// back raw through listActions() unnamed. The fold now
// grades every row through assertActionResult beside the
// id, actor, kind, title, detail, createdAt, decidedAt,
// and status grades: null (proposeAction's stamp; every
// pending row) or a non-empty string (applyDecision, the
// ONE decision seam, stamps the rejection literals, the
// never-list refusal, the skill-scan hold text,
// actionFailureReason - errorReason falls back to
// "unknown error", never empty - or execute()'s return,
// every executor return a constructed non-empty string;
// the legacy migration passes a.result ?? null through
// uncoerced), and the grade rides the store's validation
// exemption, so no action-store-failed line is ledgered
// for it. No writer trims or caps a result, so the grade
// imposes neither. The stored value never enters the
// error. This is the actions registry grading series'
// ninth field, after status, id, actor, kind, title,
// detail, createdAt, and decidedAt.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-result-shape-"));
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

/** Rewrite one stored result the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonResult(root: string, id: string, toResult: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET result=? WHERE id=?").run(toResult as string, id); }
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

test("action-result-shape: the grade dies named on every result that is neither null nor a non-empty string, and never carries the stored value", () => {
  for (const bad of [42, "", undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionResult(record({ result: bad as ActionProposal["result"] })),
      /Action result is not a valid action result/,
    );
  }
  // No writer trims or caps a result, so neither does the grade.
  for (const good of [null, "Rejected by owner", "Memory note saved (abc)", " padded outcome ", "x".repeat(5000)]) {
    assert.doesNotThrow(() => assertActionResult(record({ result: good })));
  }
  assert.throws(
    () => assertActionResult(record({ result: 42 as unknown as ActionProposal["result"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("42"),
  );
});

test("action-result-shape: a poisoned result fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonResult(root, bad.id, "");
    assert.throws(() => listActions(root), /Action result is not a valid action result/);
    assert.throws(() => actionScorecardText(root), /Action result is not a valid action result/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-result-shape: a poisoned result stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonResult(root, bad.id, "");
    assert.throws(() => findActionToDecide(root, clean.id), /Action result is not a valid action result/);
    await assert.rejects(decideAction(root, clean.id, true), /Action result is not a valid action result/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-result-shape: a clean gate reads pending nulls back exactly and decisions stamp their outcome text", async () => {
  const root = scratch();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Second card", detail: "the second proposal" });
    assert.deepEqual(listActions(root).map(x => x.result), [null, null]);
    assert.equal(findActionToDecide(root, a.id).id, a.id);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const rejected = await decideAction(root, a.id, false);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.result, "Rejected by owner");
    const approved = await decideAction(root, b.id, true);
    assert.equal(approved.status, "done");
    assert.match(approved.result ?? "", /^Memory note saved \(/);
    assert.equal(listActions(root).find(x => x.id === a.id)?.result, "Rejected by owner");
    assert.equal(listActions(root).find(x => x.id === b.id)?.result, approved.result);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
