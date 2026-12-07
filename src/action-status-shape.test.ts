import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { saveApprovalPolicy } from "./approval-policy.js";
import {
  actionScorecardText, assertActionStatus, decideAction, listActions,
  proposeAction, settleAutoApprovals, type ActionProposal,
} from "./actions.js";

// Action status grading (gap found 2026-12-06, hourly
// run 00:04 EST, proven in that run's research):
// rowToProposal cast each stored row's status straight
// to ActionStatus, so a stored status rode the ONE
// approval gate's fold ungraded while status IS the
// gate's classification. Beside one clean pending
// proposal, a proposal stored with status "PENDING"
// (the folded form) read back raw, the gate scorecard
// counted Pending 1 of the 2 stored cards, and
// decideAction on the folded card threw "Action already
// decided" - a false statement about a card nobody has
// decided, which the owner can therefore never decide.
// The fold now grades every row, and the grade rides
// the store's validation exemption - a shape failure is
// not a store failure, so no action-store-failed line
// is ledgered for it. The stored value never enters the
// error: a proposal's words are the owner's gated data,
// not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-status-shape-"));
}

function record(over: Partial<ActionProposal> = {}): ActionProposal {
  return {
    id: "action-1", actor: "sam", kind: "note", title: "Save it", detail: "the detail",
    status: "pending", createdAt: "2026-12-06T00:00:00.000Z", decidedAt: null,
    result: null, chatId: null, supersedes: null, risk: null, decidedBy: null,
    ...over,
  };
}

/** Rewrite one stored status the way a pre-grade record
 *  or a hand edit of actions.db leaves it. */
function poisonStatus(root: string, id: string, status: string): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET status=? WHERE id=?").run(status, id); }
  finally { db.close(); }
}

function storedStatus(root: string, id: string): unknown {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try {
    const row = db.prepare("SELECT status FROM actions WHERE id=?").get(id) as { status: unknown };
    return row.status;
  } finally { db.close(); }
}

test("action-status-shape: the grade dies named on every status outside the vocabulary, and never carries the stored value", () => {
  for (const bad of ["PENDING", "Done", "approved", "", " pending", 42, 0, null, undefined, true, { s: "pending" }, ["pending"]]) {
    assert.throws(
      () => assertActionStatus(record({ status: bad as ActionProposal["status"] })),
      /Action status is not a known action status/,
    );
  }
  for (const good of ["pending", "done", "rejected", "failed"]) {
    assert.doesNotThrow(() => assertActionStatus(record({ status: good as ActionProposal["status"] })));
  }
  assert.throws(
    () => assertActionStatus(record({ status: "pending-secret-value" as ActionProposal["status"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("pending-secret-value"),
  );
});

test("action-status-shape: a poisoned status fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const poisoned = proposeAction(root, { actor: "sam", kind: "note", title: "Poisoned card", detail: "a folded proposal" });
    poisonStatus(root, poisoned.id, "PENDING");
    assert.throws(() => listActions(root), /Action status is not a known action status/);
    assert.throws(() => actionScorecardText(root), /Action status is not a known action status/);
    // The grade rides the store's validation exemption:
    // a shape failure is not a store failure and ledgers
    // no action-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "action-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-status-shape: a poisoned status stops the decide seam named instead of falsely reporting the card decided", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const poisoned = proposeAction(root, { actor: "sam", kind: "note", title: "Poisoned card", detail: "a folded proposal" });
    poisonStatus(root, poisoned.id, "PENDING");
    // Before the grade, deciding the folded card threw
    // "Action already decided" - a false statement that
    // stranded the card forever. Now the seam dies named
    // on the shape, for the poisoned card and for the
    // clean one alike (the fold is whole-registry), and
    // neither stored row moves.
    await assert.rejects(decideAction(root, poisoned.id, true), /Action status is not a known action status/);
    await assert.rejects(decideAction(root, clean.id, true), /Action status is not a known action status/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, poisoned.id), "PENDING");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "action-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-status-shape: a poisoned status stops the auto-settle named and settles nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "skill", title: "Install a skill", detail: "jamie-bitflight/claude_skills@url-summarization" });
    const poisoned = proposeAction(root, { actor: "sam", kind: "note", title: "Poisoned card", detail: "a folded proposal" });
    poisonStatus(root, poisoned.id, "pending ");
    saveApprovalPolicy(root, { mode: "smart", autoKinds: ["skill"] });
    await assert.rejects(settleAutoApprovals(root), /Action status is not a known action status/);
    // Nothing settled and nothing executed: the clean
    // card's stored row is exactly as proposed.
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, poisoned.id), "pending ");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "action-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-status-shape: a clean gate reads back exactly, counts exactly, and decides", async () => {
  const root = scratch();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "First card", detail: "the first proposal" });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Second card", detail: "the second proposal" });
    const listed = listActions(root);
    assert.equal(listed.length, 2);
    assert.ok(listed.every(x => x.status === "pending"));
    const card = actionScorecardText(root);
    assert.match(card, /Approval gate: attention/);
    assert.match(card, /Pending: 2/);
    const decided = await decideAction(root, a.id, false);
    assert.equal(decided.status, "rejected");
    assert.equal(listActions(root).find(x => x.id === b.id)?.status, "pending");
    assert.match(actionScorecardText(root), /Pending: 1/);
    assert.match(actionScorecardText(root), /Rejected: 1/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "action-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
