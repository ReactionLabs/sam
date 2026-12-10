import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftBody, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft body grading (gap found 2026-12-08,
// hourly run 17:04 EST, proven in that run's
// research): rowToDraft cast each stored row's JSON
// straight to Draft, so body rode the fold
// ungraded beside the status, actor, to, channel,
// and subject grades while body IS the draft
// itself: the owner's outbound words, the text
// listDrafts returns into the CLI drafts views and
// the dashboard status payload for the owner to
// copy out and send with their own hand. Beside
// one clean control, drafts stored with body "",
// "  padded  ", " lead", 42, null, true, {}, [], or
// an 8001-char string all read back raw through
// listDrafts and getDraft unnamed. The readers now
// grade every record they return (a string that is
// its own trim, 1 to 8000 chars, the writers' only
// stored shape: createDraft trims the body, and
// draftShapeBlocker refuses an empty trimmed body
// or one whose trimmed length exceeds 8000; shape
// only, never the value), after the store touch
// closes, so a shape failure ledgers no
// draft-failed line of its own. This is the drafts
// registry grading series' sixth field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-body-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "d1", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

function rewriteBody(root: string, body: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.body = body;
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

test("draft-body-shape: the grade dies named on every misshapen body and passes the writers' shapes", () => {
  for (const bad of ["", "  padded  ", " lead", "trail ", "x".repeat(8001), 42, 0, null, undefined, true, ["body"], { a: 1 }]) {
    assert.throws(
      () => assertDraftBody(draftRow({ body: bad })),
      /Draft body is not a valid draft body/,
    );
  }
  for (const good of ["Hello", "A body with spaces inside", "Line one\nLine two", "x".repeat(8000)]) {
    assert.doesNotThrow(() => assertDraftBody(draftRow({ body: good })));
  }
});

test("draft-body-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftBody(draftRow({ body: " SecretBodyValue " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretBodyValue"),
  );
});

test("draft-body-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    for (const bad of ["", 42]) {
      rewriteBody(root, bad);
      assert.throws(() => listDrafts(root), /Draft body is not a valid draft body/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-body-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteBody(root, " padded ");
    assert.throws(() => getDraft(root, made.id), /Draft body is not a valid draft body/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-body-shape: an update over a misshapen stored body dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteBody(root, 42);
    assert.throws(
      () => updateDraft(root, made.id, { subject: "changed" }),
      /Draft body is not a valid draft body/,
    );
    assert.equal(storedRow(root).body, 42);
    assert.equal(storedRow(root).subject, "Clean");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-body-shape: clean drafts read, update, and read back exactly, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "  hello there  " });
    assert.equal(made.body, "hello there");
    assert.equal(listDrafts(root)[0]?.body, "hello there");
    assert.equal(getDraft(root, made.id)?.body, "hello there");
    const updated = updateDraft(root, made.id, { subject: "Changed" });
    assert.equal(updated?.body, "hello there");
    assert.equal(getDraft(root, made.id)?.subject, "Changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
