import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftVia, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft via grading (gap found 2026-12-08,
// hourly run 19:04 EST, proven in that run's
// research): rowToDraft cast each stored row's JSON
// straight to Draft, so via rode the fold ungraded
// beside the status, actor, to, channel, subject,
// body, and createdAt grades while via IS the
// draft's origin: how the owner's outbound words
// entered the store. Beside one clean control,
// drafts stored with via "dashboard", "CLI",
// "Proposal", "", " cli", 42, null, true, {}, [],
// or absent all read back raw through listDrafts
// and getDraft unnamed. The readers now grade
// every record they return (exactly "cli" or
// "proposal", the writers' only stored shapes:
// the CLI create door passes "cli", the ONE gate's
// draft executor passes "proposal", and createDraft
// defaults an absent via to "cli"), after the store
// touch closes, so a shape failure ledgers no
// draft-failed line of its own. This is the drafts
// registry grading series' eighth field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-via-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "d1", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

function rewriteVia(root: string, via: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (via === undefined) delete rec.via; else rec.via = via;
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

test("draft-via-shape: the grade dies named on every misshapen via and passes the writers' shapes", () => {
  for (const bad of ["dashboard", "CLI", "Proposal", "", " cli", "proposal ", 42, null, true, {}, [], ["cli"], undefined]) {
    assert.throws(
      () => assertDraftVia(draftRow({ via: bad })),
      /Draft via is not a valid draft origin/,
    );
  }
  for (const good of ["cli", "proposal"]) {
    assert.doesNotThrow(() => assertDraftVia(draftRow({ via: good })));
  }
});

test("draft-via-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftVia(draftRow({ via: "SecretOriginValue" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretOriginValue"),
  );
});

test("draft-via-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    for (const bad of ["dashboard", 42]) {
      rewriteVia(root, bad);
      assert.throws(() => listDrafts(root), /Draft via is not a valid draft origin/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-via-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteVia(root, null);
    assert.throws(() => getDraft(root, made.id), /Draft via is not a valid draft origin/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-via-shape: an update over a misshapen stored via dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    rewriteVia(root, "dashboard");
    assert.throws(
      () => updateDraft(root, made.id, { subject: "changed" }),
      /Draft via is not a valid draft origin/,
    );
    assert.equal(storedRow(root).via, "dashboard");
    assert.equal(storedRow(root).subject, "Clean");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-via-shape: clean drafts of both origins read, update, and read back exactly, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", subject: "Clean", body: "hello" });
    assert.equal(made.via, "cli");
    const proposed = createDraft(root, { actor: "sam", to: "Other", channel: "email", subject: "Gated", body: "world", via: "proposal" });
    assert.equal(proposed.via, "proposal");
    assert.equal(listDrafts(root).length, 2);
    assert.equal(getDraft(root, made.id)?.via, "cli");
    assert.equal(getDraft(root, proposed.id)?.via, "proposal");
    const updated = updateDraft(root, made.id, { subject: "Changed" });
    assert.equal(updated?.via, "cli");
    assert.equal(getDraft(root, made.id)?.subject, "Changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
