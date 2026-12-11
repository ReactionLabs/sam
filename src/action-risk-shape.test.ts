import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { MemoryStore } from "./memory.js";
import {
  actionScorecardText, assertActionRisk, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action risk grading (gap found 2026-12-10, hourly
// run 22:04 EST, proven in that run's research):
// rowToProposal cast the stored risk straight to
// ProposalRisk, so risk rode the ONE approval gate's
// fold ungraded while risk IS the proposal's
// deterministic risk class (the approvals surface
// prints it on the card; it is the stamp
// classifyProposal computed at proposal time).
// Beside one clean record, proposals stored with
// risk "", " ", "INTERNAL", "Internal", " internal",
// "internal ", "high", or "low" read back raw
// through listActions() unnamed; the live registry
// legitimately carries exactly three shapes
// (internal, consequential, and null on legacy
// records predating the approvals engine stamp).
// The fold now grades every row through
// assertActionRisk beside the id, actor, kind,
// title, detail, createdAt, decidedAt, result,
// chatId, supersedes, and status grades: null, or
// exactly "internal", or exactly "consequential"
// (proposeAction stamps classifyProposal's closed
// set for every new proposal; applyDecision never
// rewrites risk; the legacy migration passes
// a.risk ?? null through uncoerced), and the grade
// rides the store's validation exemption, so no
// action-store-failed line is ledgered for it. The
// grade is the writers' closed set, not a
// recomputation against the row's kind: the
// auto-settle path recomputes through
// approvalAutoVia and never trusts the stored
// stamp. The stored value never enters the error.
// This is the actions registry grading series'
// twelfth field, after status, id, actor, kind,
// title, detail, createdAt, decidedAt, result,
// chatId, and supersedes.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-risk-shape-"));
}

function record(over: Partial<ActionProposal> = {}): ActionProposal {
  return {
    id: "4f6570c3-8ddd-48a2-8736-b031d87c7367", actor: "sam", kind: "note",
    title: "Save it", detail: "the detail",
    status: "pending", createdAt: "2026-12-10T22:00:00.000Z", decidedAt: null,
    result: null, chatId: null, supersedes: null, risk: "internal", decidedBy: null,
    ...over,
  };
}

/** Rewrite one stored risk the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonRisk(root: string, id: string, toRisk: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET risk=? WHERE id=?").run(toRisk as string, id); }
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

/** Seed one live core memory record and return its id, the
 *  only supersedes target proposeAction will accept. */
function seedRecord(root: string): string {
  const store = new MemoryStore(join(root, ".sam", "missions.db"));
  try { return store.add({ kind: "observation", content: "the old text", source: "test", scope: "core" }).id; }
  finally { store.close(); }
}

test("action-risk-shape: the grade dies named on every risk outside the closed set, and never carries the stored value", () => {
  for (const bad of ["", " ", "INTERNAL", "Internal", " internal", "internal ", "CONSEQUENTIAL", "high", "low", 42, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionRisk(record({ risk: bad as ActionProposal["risk"] })),
      /Action risk is not a valid action risk/,
    );
  }
  for (const good of [null, "internal", "consequential"]) {
    assert.doesNotThrow(() => assertActionRisk(record({ risk: good as ActionProposal["risk"] })));
  }
  assert.throws(
    () => assertActionRisk(record({ risk: "high" as unknown as ActionProposal["risk"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("high"),
  );
});

test("action-risk-shape: a poisoned risk fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonRisk(root, bad.id, "INTERNAL");
    assert.throws(() => listActions(root), /Action risk is not a valid action risk/);
    assert.throws(() => actionScorecardText(root), /Action risk is not a valid action risk/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-risk-shape: a poisoned risk stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonRisk(root, bad.id, "high");
    assert.throws(() => findActionToDecide(root, clean.id), /Action risk is not a valid action risk/);
    await assert.rejects(decideAction(root, clean.id, true), /Action risk is not a valid action risk/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-risk-shape: a clean gate reads internal, consequential, and legacy null back exactly, decided rows keep their stamp", async () => {
  const root = scratch();
  try {
    const targetId = seedRecord(root);
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "Patch card", detail: "the corrected text", supersedes: targetId });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Plain card", detail: "the second proposal" });
    const c = proposeAction(root, { actor: "sam", kind: "note", title: "Legacy card", detail: "the third proposal" });
    poisonRisk(root, c.id, null);
    assert.deepEqual(listActions(root).map(x => x.risk), ["consequential", "internal", null]);
    assert.equal(findActionToDecide(root, a.id).risk, "consequential");
    assert.match(actionScorecardText(root), /Pending: 3/);
    const approved = await decideAction(root, a.id, true);
    assert.equal(approved.status, "done");
    assert.equal(approved.risk, "consequential");
    const rejected = await decideAction(root, b.id, false);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.risk, "internal");
    assert.equal(listActions(root).find(x => x.id === c.id)?.risk, null);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
