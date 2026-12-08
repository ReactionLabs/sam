import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftTo, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft to grading (gap found 2026-12-08, hourly
// run 14:04 EST, proven in that run's research):
// rowToDraft cast each stored row's JSON straight to
// Draft, so to rode the fold ungraded beside the
// status and actor grades while to IS the draft's
// recipient: listDrafts returns it raw into the CLI
// drafts views and the dashboard status payload,
// createDraft's ledger line is "Drafted <channel>
// to <to>" (the draft scorecard parses that line),
// and createDraft's no-drafts contact fence keys on
// the recipient name. Beside one clean control,
// drafts stored with to "", "  padded  ", " lead",
// "trail ", 42, null, true, {}, [], or a 121-char
// string all read back raw through listDrafts and
// getDraft unnamed. The readers now grade every
// record they return (a string that is its own
// trim, 1 to 120 chars, exactly draftShapeBlocker's
// recipient rule the writers enforce; shape only,
// never the value), after the store touch closes,
// so a shape failure ledgers no draft-failed line
// of its own. This is the drafts registry grading
// series' third field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-to-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "d1", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

/** Rewrite the stored to inside the scratch root's
 *  one draft's JSON through raw SQL, the shape a
 *  pre-grade record or a hand edit of the data column
 *  leaves. */
function rewriteTo(root: string, to: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.to = to;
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

test("draft-to-shape: the grade dies named on every misshapen recipient and passes the writers' shapes", () => {
  for (const bad of ["", " ", "  padded  ", " lead", "trail ", "x".repeat(121), 42, 0, undefined, null, true, ["Someone"], { a: 1 }]) {
    assert.throws(
      () => assertDraftTo(draftRow({ to: bad })),
      /Draft to is not a valid draft recipient/,
    );
  }
  for (const good of ["Someone", "a", "John Smith", "someone@example.com", "x".repeat(120)]) {
    assert.doesNotThrow(() => assertDraftTo(draftRow({ to: good })));
  }
});

test("draft-to-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftTo(draftRow({ to: " SecretRecipientValue " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretRecipientValue"),
  );
});

test("draft-to-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    for (const bad of ["", 42]) {
      rewriteTo(root, bad);
      assert.throws(() => listDrafts(root), /Draft to is not a valid draft recipient/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-to-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    rewriteTo(root, " padded ");
    assert.throws(() => getDraft(root, made.id), /Draft to is not a valid draft recipient/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-to-shape: an update over a misshapen stored recipient dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    rewriteTo(root, 42);
    assert.throws(
      () => updateDraft(root, made.id, { body: "changed" }),
      /Draft to is not a valid draft recipient/,
    );
    assert.equal(storedRow(root).to, 42);
    assert.equal(storedRow(root).body, "hello");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-to-shape: clean drafts read, update, and read back exactly, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    assert.equal(made.to, "Someone");
    assert.equal(listDrafts(root)[0]?.to, "Someone");
    assert.equal(getDraft(root, made.id)?.to, "Someone");
    const updated = updateDraft(root, made.id, { body: "changed" });
    assert.equal(updated?.to, "Someone");
    assert.equal(getDraft(root, made.id)?.body, "changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
