import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftId, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft id grading (gap found 2026-12-08,
// hourly run 20:04 EST, proven in that run's
// research): rowToDraft cast each stored row's JSON
// straight to Draft, so id rode the fold ungraded
// beside the status, actor, to, channel, subject,
// body, createdAt, and via grades while id IS the
// draft's key: the store's primary key and the only
// handle the show / remove doors address a draft
// by, and findDraftRow looks a row up by its id
// column, so a misshapen data id claims a key that
// is not the key of the row that holds it. Beside
// one clean control, drafts stored with id 42, "",
// "   ", " padded", "padded ", null, true, {}, [],
// or absent all read back raw through listDrafts
// and getDraft unnamed. The readers now grade
// every record they return (a string that is its
// own trim and at least one character, the
// writers' only stored shape: createDraft stamps a
// randomUUID, updateDraft forces the current id on
// every patch, and the legacy migration imports
// only a non-empty string id), after the store
// touch closes, so a shape failure ledgers no
// draft-failed line of its own. This is the drafts
// registry grading series' ninth and final field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-id-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "11111111-1111-4111-8111-111111111111", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

function rewriteId(root: string, id: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (id === undefined) delete rec.id; else rec.id = id;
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

test("draft-id-shape: the grade dies named on every misshapen id and passes the writers' shapes", () => {
  for (const bad of [42, "", "   ", " d1", "d1 ", " d1 ", null, true, {}, [], ["d1"], undefined]) {
    assert.throws(
      () => assertDraftId(draftRow({ id: bad })),
      /Draft id is not a valid draft id/,
    );
  }
  for (const good of ["11111111-1111-4111-8111-111111111111", "d1", "a-bc"]) {
    assert.doesNotThrow(() => assertDraftId(draftRow({ id: good })));
  }
});

test("draft-id-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftId(draftRow({ id: " SecretIdValue " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretIdValue"),
  );
});

test("draft-id-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    for (const bad of [42, ""]) {
      rewriteId(root, bad);
      assert.throws(() => listDrafts(root), /Draft id is not a valid draft id/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-id-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteId(root, null);
    assert.throws(() => getDraft(root, made.id), /Draft id is not a valid draft id/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-id-shape: an update over a misshapen stored id dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteId(root, " padded");
    assert.throws(
      () => updateDraft(root, made.id, { subject: "changed" }),
      /Draft id is not a valid draft id/,
    );
    assert.equal(storedRow(root).id, " padded");
    assert.equal(storedRow(root).subject, "Clean");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-id-shape: clean drafts read, update, and read back exactly under their stamped ids, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    assert.match(made.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const proposed = createDraft(root, { actor: "sam", to: "Other", channel: "email", subject: "Gated", body: "world", via: "proposal" });
    assert.equal(listDrafts(root).length, 2);
    assert.deepEqual(listDrafts(root).map(d => d.id), [made.id, proposed.id]);
    assert.equal(getDraft(root, made.id)?.id, made.id);
    assert.equal(getDraft(root, proposed.id)?.id, proposed.id);
    const updated = updateDraft(root, made.id, { subject: "Changed" });
    assert.equal(updated?.id, made.id);
    assert.equal(getDraft(root, made.id)?.subject, "Changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
