import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftStatus, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft status grading (gap found 2026-12-08, hourly
// run 12:04 EST, proven in that run's research):
// rowToDraft cast each stored row's JSON straight to
// Draft, and the drafts module carried no field grade
// at all, so status rode the fold ungraded while status
// IS the draft's P12 line: a draft is where SAM's power
// stops (there is deliberately no send function anywhere
// behind it), the type is the literal "draft",
// createDraft writes that literal, and updateDraft
// forces it on every patch. Beside one clean control,
// drafts stored with status "sent", 42, "", null, true,
// {}, [], "Draft", or " draft" all read back raw through
// listDrafts and getDraft unnamed - a stored "sent"
// serves into the CLI drafts views and the dashboard
// status payload as a claim that the owner's outbound
// words were sent, a state SAM can never produce. The
// readers now grade every record they return (status is
// exactly "draft", the writers' only shape; shape only,
// never the value), after the store touch closes, so a
// shape failure ledgers no draft-failed line of its own.
// This opens the drafts registry grading series.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-status-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "d1", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

/** Rewrite the stored status inside the scratch root's
 *  one draft's JSON through raw SQL, the shape a
 *  pre-grade record or a hand edit of the data column
 *  leaves. */
function rewriteStatus(root: string, status: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.status = status;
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

test("draft-status-shape: the grade dies named on every misshapen status and passes the one writer shape", () => {
  for (const bad of ["sent", "archived", "Draft", " draft", "draft ", "", 42, 0, undefined, null, true, ["draft"], { s: 1 }]) {
    assert.throws(
      () => assertDraftStatus(draftRow({ status: bad })),
      /Draft status is not a valid draft status/,
    );
  }
  assert.doesNotThrow(() => assertDraftStatus(draftRow()));
});

test("draft-status-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftStatus(draftRow({ status: "SecretStatusValue" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretStatusValue"),
  );
});

test("draft-status-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    for (const bad of ["sent", 42]) {
      rewriteStatus(root, bad);
      assert.throws(() => listDrafts(root), /Draft status is not a valid draft status/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-status-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    rewriteStatus(root, "sent");
    assert.throws(() => getDraft(root, made.id), /Draft status is not a valid draft status/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-status-shape: an update over a misshapen stored status dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    rewriteStatus(root, "sent");
    assert.throws(
      () => updateDraft(root, made.id, { body: "changed" }),
      /Draft status is not a valid draft status/,
    );
    assert.equal(storedRow(root).status, "sent");
    assert.equal(storedRow(root).body, "hello");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-status-shape: clean drafts read, update, and read back exactly, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    assert.equal(made.status, "draft");
    assert.equal(listDrafts(root).length, 1);
    assert.equal(getDraft(root, made.id)?.status, "draft");
    const updated = updateDraft(root, made.id, { body: "changed" });
    assert.equal(updated?.status, "draft");
    assert.equal(getDraft(root, made.id)?.body, "changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
