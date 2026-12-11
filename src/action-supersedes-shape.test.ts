import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { MemoryStore } from "./memory.js";
import {
  actionScorecardText, assertActionSupersedes, decideAction, findActionToDecide,
  listActions, proposeAction, type ActionProposal,
} from "./actions.js";

// Action supersedes grading (gap found 2026-12-10, hourly
// run 21:04 EST, proven in that run's research):
// rowToProposal passed the stored supersedes straight
// through (?? null only), so supersedes rode the ONE
// approval gate's fold ungraded while supersedes IS the
// proposal's patch binding (on approval the new note
// saves and that record is archived, classifyProposal
// makes any superseding note consequential, and the
// auto-settle path reads it to refuse smart settlement).
// Beside one clean record, proposals stored with
// supersedes "", " ", " padded", or "padded " read back
// raw through listActions() unnamed; rows that patch
// nothing legitimately carry null. The fold now grades
// every row through assertActionSupersedes beside the
// id, actor, kind, title, detail, createdAt, decidedAt,
// result, chatId, and status grades: null, or a
// non-empty string that is its own trim (the note doors
// pre-validate the target through validatePatchTarget,
// proposeAction validates a note kind's supersedes at
// proposal time through validateNotePatch and stamps
// null for every other kind, and the legacy migration
// passes a.supersedes ?? null through uncoerced), and
// the grade rides the store's validation exemption, so
// no action-store-failed line is ledgered for it. The
// grade is shape only, never registry membership and
// never a strict UUID ruling: execution's own
// notePatchBlocker answers for a dead target at
// approval time. The stored value never enters the
// error. This is the actions registry grading series'
// eleventh field, after status, id, actor, kind, title,
// detail, createdAt, decidedAt, result, and chatId.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-action-supersedes-shape-"));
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

/** Rewrite one stored supersedes the way a pre-grade record or
 *  a hand edit of actions.db leaves it. */
function poisonSupersedes(root: string, id: string, toSupersedes: unknown): void {
  const db = openDatabase(join(root, ".sam", "actions.db"));
  try { db.prepare("UPDATE actions SET supersedes=? WHERE id=?").run(toSupersedes as string, id); }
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

test("action-supersedes-shape: the grade dies named on every supersedes that is neither null nor a non-empty trimmed string, and never carries the stored value", () => {
  for (const bad of ["", " ", " padded", "padded ", 42, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertActionSupersedes(record({ supersedes: bad as ActionProposal["supersedes"] })),
      /Action supersedes is not a valid action supersedes/,
    );
  }
  // Shape only: a well-formed id naming no live record still
  // reads back, and no UUID shape is imposed.
  for (const good of [null, "5d363679-6e35-4e42-bf77-5e20794205be", "record-1", "a"]) {
    assert.doesNotThrow(() => assertActionSupersedes(record({ supersedes: good })));
  }
  assert.throws(
    () => assertActionSupersedes(record({ supersedes: " padded" as unknown as ActionProposal["supersedes"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("padded"),
  );
});

test("action-supersedes-shape: a poisoned supersedes fails the gate read named, with no store-failure line", () => {
  const root = scratch();
  try {
    proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonSupersedes(root, bad.id, "");
    assert.throws(() => listActions(root), /Action supersedes is not a valid action supersedes/);
    assert.throws(() => actionScorecardText(root), /Action supersedes is not a valid action supersedes/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedStatus(root, bad.id), "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-supersedes-shape: a poisoned supersedes stops the decide seams named and decides nothing", async () => {
  const root = scratch();
  try {
    const clean = proposeAction(root, { actor: "sam", kind: "note", title: "Clean card", detail: "a clean proposal" });
    const bad = proposeAction(root, { actor: "sam", kind: "note", title: "Bad card", detail: "a poisoned proposal" });
    poisonSupersedes(root, bad.id, " padded");
    assert.throws(() => findActionToDecide(root, clean.id), /Action supersedes is not a valid action supersedes/);
    await assert.rejects(decideAction(root, clean.id, true), /Action supersedes is not a valid action supersedes/);
    assert.equal(storedStatus(root, clean.id), "pending");
    assert.equal(storedStatus(root, bad.id), "pending");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action-supersedes-shape: a clean gate reads null and a real supersedes back exactly and approval still patches the record", async () => {
  const root = scratch();
  try {
    const targetId = seedRecord(root);
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "Patch card", detail: "the corrected text", supersedes: targetId });
    const b = proposeAction(root, { actor: "sam", kind: "note", title: "Plain card", detail: "the second proposal" });
    assert.deepEqual(listActions(root).map(x => x.supersedes), [targetId, null]);
    assert.equal(findActionToDecide(root, a.id).supersedes, targetId);
    assert.match(actionScorecardText(root), /Pending: 2/);
    const approved = await decideAction(root, a.id, true);
    assert.equal(approved.status, "done");
    assert.equal(approved.supersedes, targetId);
    assert.match(approved.result ?? "", /superseding record archived/);
    const rejected = await decideAction(root, b.id, false);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.supersedes, null);
    assert.equal(listActions(root).find(x => x.id === a.id)?.supersedes, targetId);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
