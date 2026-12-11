import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { saveApprovalPolicy } from "./approval-policy.js";
import {
  actionScorecardText, assertActionDecidedBy, decideAction, findActionToDecide,
  listActions, proposeAction, settleAutoApprovals, type ActionProposal,
} from "./actions.js";

// Action decidedBy grading (gap found 2026-12-10,
// hourly run 23:04 EST, proven in that run's
// research): rowToProposal passed the stored
// decided_by straight through (?? null only), so
// decidedBy rode the ONE approval gate's fold
// ungraded while decidedBy IS the proposal's decider
// stamp (own-tools prints it on the executed result;
// execute() reads its auto: prefix to decide whether
// a skill install rides the content scan; the
// proposal scorecard's via fold parses it). Beside
// one clean record, proposals stored with decided_by
// "", " ", "OWNER", "Owner", " owner", "owner ",
// "auto", "auto:manual", "auto:SMART", "sam", or
// "dip" read back raw through listActions() unnamed;
// the live registry legitimately carries exactly
// three shapes (null on pending rows and legacy
// records predating the approvals engine stamp,
// "owner", and "auto:smart"; the writer also
// produces "auto:off"). The fold now grades every
// row through assertActionDecidedBy beside the id,
// actor, kind, title, detail, createdAt, decidedAt,
// result, chatId, supersedes, risk, and status
// grades: null, or exactly "owner", or exactly
// "auto:smart", or exactly "auto:off" (proposeAction
// stamps null; applyDecision, the ONE decision seam,
// stamps "owner" from decideAction or the auto via
// from settleAutoApprovals, reverting to null only
// on the skill-scan hold; the legacy migration
// passes a.decidedBy ?? null through uncoerced),
// and the grade rides the store's validation
// exemption, so no action-store-failed line is
// ledgered for it. The grade is the writers' closed
// set, not a consistency ruling against the row's
// status. The stored value never enters the error.
// This is the actions registry grading series'
// thirteenth and FINAL field, after status, id,
// actor, kind, title, detail, createdAt, decidedAt,
// result, chatId, supersedes, and risk; it closes
// the actions series and completes the stored-shape
// registry census.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-decidedby-shape-"));
}

function record(over: Partial<ActionProposal> = {}): ActionProposal {
  return {
    id: "4f6570c3-8ddd-48a2-8736-b031d87c7367", actor: "sam", kind: "note",
    title: "Save it", detail: "the detail",
    status: "pending", createdAt: "2026-12-10T23:00:00.000Z", decidedAt: null,
    result: null, chatId: null, supersedes: null, risk: "internal", decidedBy: null,
    ...over,
  };
}

/** Rewrite one stored decidedBy the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonDecidedBy(root: string, id: string, toDecidedBy: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET decided_by=? WHERE id=?").run(toDecidedBy as string, id); }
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

test("action-decidedby-shape: the grade dies named on every decidedBy outside the closed set, and never carries the stored value", () => {
  for (const bad of ["", " ", "OWNER", "Owner", " owner", "owner ", "auto", "auto:manual", "auto:SMART", "auto:off ", "sam", "dip", 42, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionDecidedBy(record({ decidedBy: bad as ActionProposal["decidedBy"] })),
      /Action decidedBy is not a valid action decidedBy/,
    );
  }
  for (const good of [null, "owner", "auto:smart", "auto:off"]) {
    assert.doesNotThrow(() => assertActionDecidedBy(record({ decidedBy: good as ActionProposal["decidedBy"] })));
  }
  assert.throws(
    () => assertActionDecidedBy(record({ decidedBy: "auto:manual" as unknown as ActionProposal["decidedBy"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("auto:manual"),
  );
});

test("action-decidedby-shape: a poisoned decidedBy fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonDecidedBy(root, bad.id, "OWNER");
    assert.throws(() => listActions(root), /Action decidedBy is not a valid action decidedBy/);
    assert.throws(() => actionScorecardText(root), /Action decidedBy is not a valid action decidedBy/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-decidedby-shape: a poisoned decidedBy stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonDecidedBy(root, bad.id, "dip");
    assert.throws(() => findActionToDecide(root, clean.id), /Action decidedBy is not a valid action decidedBy/);
    await assert.rejects(decideAction(root, clean.id, true), /Action decidedBy is not a valid action decidedBy/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-decidedby-shape: a clean gate reads pending null, owner, and auto stamps back exactly", async () => {
  const root = scratch();
  try {
    saveApprovalPolicy(root, { mode: "smart", autoKinds: ["note"] });
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "Auto card", detail: "the auto proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Owner card", detail: "the owner proposal" });
    const c = proposeAction(root, { actor: "sam", kind: "note", title: "Pending card", detail: "the pending proposal" });
    poisonDecidedBy(root, c.id, null);
    assert.deepEqual(listActions(root).map(x => x.decidedBy), [null, null, null]);
    assert.match(actionScorecardText(root), /Pending: 3/);
    const settled = await settleAutoApprovals(root, a.id);
    assert.equal(settled.length, 1);
    assert.equal(settled[0].decidedBy, "auto:smart");
    const approved = await decideAction(root, b.id, true);
    assert.equal(approved.status, "done");
    assert.equal(approved.decidedBy, "owner");
    const rejected = await decideAction(root, c.id, false);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.decidedBy, "owner");
    assert.deepEqual(listActions(root).map(x => x.decidedBy), ["auto:smart", "owner", "owner"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
