import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftActor, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft actor grading (gap found 2026-12-08, hourly
// run 13:04 EST, proven in that run's research):
// rowToDraft cast each stored row's JSON straight to
// Draft, so actor rode the fold ungraded beside the
// status grade while actor IS the draft's attribution:
// listDrafts returns it raw into the CLI drafts views
// and the dashboard status payload, describeDraft
// prints it in registry refusals, and createDraft's
// ledger line carries it as its ledger actor. Beside
// one clean control, drafts stored with actor
// "../escape", "Sam", "SAM", "", 42, null, true, {},
// [], " sam", "a b", "-bad", or "9bad" all read back
// raw through listDrafts and getDraft unnamed. The
// readers now grade every record they return (a
// string matching the writers' profile pattern,
// exactly createDraft's own validation; shape only,
// never the value), after the store touch closes, so
// a shape failure ledgers no draft-failed line of its
// own. A well-formed actor naming no live profile
// still passes: this grade is shape, not registry
// existence. This is the drafts registry grading
// series' second field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-actor-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "d1", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

/** Rewrite the stored actor inside the scratch root's
 *  one draft's JSON through raw SQL, the shape a
 *  pre-grade record or a hand edit of the data column
 *  leaves. */
function rewriteActor(root: string, actor: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.actor = actor;
    db.prepare("UPDATE drafts SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

function storedRow(root: string): Record<string, unknown> {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT data FROM drafts").get() as { data: string };
    return JSON.parse(row.data) as Record<string, unknown>;
  } finally { db.close(); }
}

test("draft-actor-shape: the grade dies named on every misshapen actor and passes the writers' shapes", () => {
  for (const bad of ["../escape", "Sam", "SAM", "", " sam", "sam ", "a b", "-bad", "9bad", ".bad", "_bad", "a".repeat(65), 42, 0, undefined, null, true, ["sam"], { a: 1 }]) {
    assert.throws(
      () => assertDraftActor(draftRow({ actor: bad })),
      /Draft actor is not a valid draft actor/,
    );
  }
  for (const good of ["sam", "trading", "second-shift", "a", "a.b_c-d9", "a".repeat(64)]) {
    assert.doesNotThrow(() => assertDraftActor(draftRow({ actor: good })));
  }
});

test("draft-actor-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftActor(draftRow({ actor: "SecretActorValue" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretActorValue"),
  );
});

test("draft-actor-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    for (const bad of ["../escape", 42]) {
      rewriteActor(root, bad);
      assert.throws(() => listDrafts(root), /Draft actor is not a valid draft actor/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-actor-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    rewriteActor(root, "Sam");
    assert.throws(() => getDraft(root, made.id), /Draft actor is not a valid draft actor/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-actor-shape: an update over a misshapen stored actor dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    rewriteActor(root, "../escape");
    assert.throws(
      () => updateDraft(root, made.id, { body: "changed" }),
      /Draft actor is not a valid draft actor/,
    );
    assert.equal(storedRow(root).actor, "../escape");
    assert.equal(storedRow(root).body, "hello");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-actor-shape: clean drafts read, update, and read back exactly, a well-formed unknown profile passes, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    assert.equal(made.actor, "sam");
    rewriteActor(root, "removed-profile");
    assert.equal(listDrafts(root)[0]?.actor, "removed-profile");
    assert.equal(getDraft(root, made.id)?.actor, "removed-profile");
    const updated = updateDraft(root, made.id, { body: "changed" });
    assert.equal(updated?.actor, "removed-profile");
    assert.equal(getDraft(root, made.id)?.body, "changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
