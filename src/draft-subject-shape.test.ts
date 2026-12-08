import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftSubject, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft subject grading (gap found 2026-12-08,
// hourly run 16:04 EST, proven in that run's
// research): rowToDraft cast each stored row's JSON
// straight to Draft, so subject rode the fold
// ungraded beside the status, actor, to, and channel
// grades while subject IS the draft's headline:
// listDrafts returns it raw into the CLI drafts views
// and the dashboard status payload, and createDraft's
// ledger line carries it ("Drafted <channel> to
// <to>: <subject>", the line the draft scorecard
// parses). Beside one clean control, drafts stored
// with subject "", "  padded  ", " lead", "trail ",
// 42, true, {}, [], or a 201-char string all read
// back raw through listDrafts and getDraft unnamed.
// The readers now grade every record they return
// (null, or a string that is its own trim, 1 to 200
// chars, the writers' only stored shape: createDraft
// trims the subject, an empty trimmed value stores
// null, and draftShapeBlocker refuses a subject whose
// trimmed length exceeds 200; shape only, never the
// value), after the store touch closes, so a shape
// failure ledgers no draft-failed line of its own.
// This is the drafts registry grading series' fifth
// field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-subject-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "d1", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

function rewriteSubject(root: string, subject: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.subject = subject;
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

test("draft-subject-shape: the grade dies named on every misshapen subject and passes the writers' shapes", () => {
  for (const bad of ["", "  padded  ", " lead", "trail ", "x".repeat(201), 42, 0, undefined, true, ["subject"], { a: 1 }]) {
    assert.throws(
      () => assertDraftSubject(draftRow({ subject: bad })),
      /Draft subject is not a valid draft subject/,
    );
  }
  for (const good of [null, "Hello", "A subject with spaces inside", "x".repeat(200)]) {
    assert.doesNotThrow(() => assertDraftSubject(draftRow({ subject: good })));
  }
});

test("draft-subject-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftSubject(draftRow({ subject: " SecretSubjectValue " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretSubjectValue"),
  );
});

test("draft-subject-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    for (const bad of ["", 42]) {
      rewriteSubject(root, bad);
      assert.throws(() => listDrafts(root), /Draft subject is not a valid draft subject/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-subject-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteSubject(root, " padded ");
    assert.throws(() => getDraft(root, made.id), /Draft subject is not a valid draft subject/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-subject-shape: an update over a misshapen stored subject dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteSubject(root, 42);
    assert.throws(
      () => updateDraft(root, made.id, { body: "changed" }),
      /Draft subject is not a valid draft subject/,
    );
    assert.equal(storedRow(root).subject, 42);
    assert.equal(storedRow(root).body, "hello");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-subject-shape: clean drafts read, update, and read back exactly, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "  Clean subject  ", body: "hello" });
    assert.equal(made.subject, "Clean subject");
    assert.equal(listDrafts(root)[0]?.subject, "Clean subject");
    assert.equal(getDraft(root, made.id)?.subject, "Clean subject");
    const subjectless = createDraft(root, { actor: "sam", to: "Someone Else", body: "hi" });
    assert.equal(subjectless.subject, null);
    assert.equal(getDraft(root, subjectless.id)?.subject, null);
    const blank = createDraft(root, { actor: "sam", to: "Third Person", subject: "   ", body: "hi" });
    assert.equal(blank.subject, null);
    const updated = updateDraft(root, made.id, { body: "changed" });
    assert.equal(updated?.subject, "Clean subject");
    assert.equal(getDraft(root, made.id)?.body, "changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
