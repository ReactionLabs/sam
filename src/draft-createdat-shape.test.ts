import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftCreatedAt, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft createdAt grading (gap found 2026-12-08,
// hourly run 18:04 EST, proven in that run's
// research): rowToDraft cast each stored row's JSON
// straight to Draft, so createdAt rode the fold
// ungraded beside the status, actor, to, channel,
// subject, and body grades while createdAt IS the
// draft's creation stamp. Beside one clean control,
// drafts stored with createdAt 42, "", "not-a-date",
// null, true, {}, [], or absent all read back raw
// through listDrafts and getDraft unnamed. The
// readers now grade every record they return (a
// string Date.parse reads to a finite time, the
// writers' only stored shape: createDraft stamps
// new Date().toISOString(); shape plus
// parseability, never a value ruling), after the
// store touch closes, so a shape failure ledgers
// no draft-failed line of its own. This is the
// drafts registry grading series' seventh field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-createdat-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "d1", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

function rewriteCreatedAt(root: string, createdAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (createdAt === undefined) delete rec.createdAt; else rec.createdAt = createdAt;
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

test("draft-createdat-shape: the grade dies named on every misshapen createdAt and passes the writers' shapes", () => {
  for (const bad of [42, "", "not-a-date", null, true, {}, [], ["2026-12-08"], undefined]) {
    assert.throws(
      () => assertDraftCreatedAt(draftRow({ createdAt: bad })),
      /Draft createdAt is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-08T00:00:00.000Z", "2026-12-08", "2020-01-01T12:00:00Z"]) {
    assert.doesNotThrow(() => assertDraftCreatedAt(draftRow({ createdAt: good })));
  }
});

test("draft-createdat-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftCreatedAt(draftRow({ createdAt: "SecretStampValue" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretStampValue"),
  );
});

test("draft-createdat-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    for (const bad of [42, "not-a-date"]) {
      rewriteCreatedAt(root, bad);
      assert.throws(() => listDrafts(root), /Draft createdAt is not a valid timestamp/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-createdat-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteCreatedAt(root, null);
    assert.throws(() => getDraft(root, made.id), /Draft createdAt is not a valid timestamp/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-createdat-shape: an update over a misshapen stored createdAt dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteCreatedAt(root, 42);
    assert.throws(
      () => updateDraft(root, made.id, { subject: "changed" }),
      /Draft createdAt is not a valid timestamp/,
    );
    assert.equal(storedRow(root).createdAt, 42);
    assert.equal(storedRow(root).subject, "Clean");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-createdat-shape: clean drafts read, update, and read back exactly, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    assert.equal(listDrafts(root)[0]?.createdAt, made.createdAt);
    assert.equal(getDraft(root, made.id)?.createdAt, made.createdAt);
    const updated = updateDraft(root, made.id, { subject: "Changed" });
    assert.equal(updated?.createdAt, made.createdAt);
    assert.equal(getDraft(root, made.id)?.subject, "Changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
