import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDraftChannel, createDraft, getDraft, listDrafts, updateDraft, type Draft } from "./drafts.js";
import { openDatabase } from "./sqlite.js";

// Draft channel grading (gap found 2026-12-08,
// hourly run 15:04 EST, proven in that run's
// research): rowToDraft cast each stored row's JSON
// straight to Draft, so channel rode the fold
// ungraded beside the status, actor, and to grades
// while channel IS the draft's bucket: listDrafts
// returns it raw into the CLI drafts views and the
// dashboard status payload, describeDraft prints it
// in registry refusals, and the draft scorecard
// buckets drafts by channel (the five names in the
// module's CHANNELS registry). Beside one clean
// control, drafts stored with channel "sms",
// "Email", "EMAIL", " email", "email ", "", 42,
// null, true, {}, [], "e mail", or "e-mail" all
// read back raw through listDrafts and getDraft
// unnamed. The readers now grade every record they
// return (a string exactly equal to one of the
// five CHANNELS, the writers' only stored shape:
// createDraft trims and lowercases, then
// draftShapeBlocker / draftChannelBlocker refuses
// anything else, and an absent channel stores the
// "message" default; shape only, never the value),
// after the store touch closes, so a shape failure
// ledgers no draft-failed line of its own. This is
// the drafts registry grading series' fourth field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-draft-channel-shape-"));
}

function draftRow(over: Record<string, unknown> = {}): Draft {
  return {
    id: "d1", actor: "sam", to: "Someone", channel: "email", subject: null,
    body: "hello", status: "draft", createdAt: "2026-12-08T00:00:00.000Z", via: "cli",
    ...over,
  } as Draft;
}

/** Rewrite the stored channel inside the scratch
 *  root's one draft's JSON through raw SQL, the
 *  shape a pre-grade record or a hand edit of the
 *  data column leaves. */
function rewriteChannel(root: string, channel: unknown): void {
  const db = openDatabase(join(root, ".sam", "drafts.db"));
  try {
    const row = db.prepare("SELECT id, data FROM drafts").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.channel = channel;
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

test("draft-channel-shape: the grade dies named on every misshapen channel and passes the writers' shapes", () => {
  for (const bad of ["sms", "Email", "EMAIL", " email", "email ", "", "e mail", "e-mail", "messages", 42, 0, undefined, null, true, ["email"], { a: 1 }]) {
    assert.throws(
      () => assertDraftChannel(draftRow({ channel: bad })),
      /Draft channel is not a valid draft channel/,
    );
  }
  for (const good of ["email", "text", "message", "letter", "other"]) {
    assert.doesNotThrow(() => assertDraftChannel(draftRow({ channel: good })));
  }
});

test("draft-channel-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDraftChannel(draftRow({ channel: "SecretChannelValue" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretChannelValue"),
  );
});

test("draft-channel-shape: misshapen rows die named at the list read seam and ledger no draft-failed line of their own", () => {
  const root = scratch();
  try {
    createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    for (const bad of ["sms", 42]) {
      rewriteChannel(root, bad);
      assert.throws(() => listDrafts(root), /Draft channel is not a valid draft channel/);
      assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-channel-shape: the row seam dies named too, and ledgers no draft-failed line through the getDraft wrapper", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    rewriteChannel(root, "Email");
    assert.throws(() => getDraft(root, made.id), /Draft channel is not a valid draft channel/);
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-channel-shape: an update over a misshapen stored channel dies named at the row seam instead of healing the phantom", () => {
  const root = scratch();
  try {
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    rewriteChannel(root, 42);
    assert.throws(
      () => updateDraft(root, made.id, { body: "changed" }),
      /Draft channel is not a valid draft channel/,
    );
    assert.equal(storedRow(root).channel, 42);
    assert.equal(storedRow(root).body, "hello");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft-channel-shape: clean drafts read, update, and read back exactly, and an absent store reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listDrafts(root), []);
    const made = createDraft(root, { actor: "sam", to: "Someone", channel: "email", body: "hello" });
    assert.equal(made.channel, "email");
    assert.equal(listDrafts(root)[0]?.channel, "email");
    assert.equal(getDraft(root, made.id)?.channel, "email");
    const defaulted = createDraft(root, { actor: "sam", to: "Someone Else", body: "hi" });
    assert.equal(defaulted.channel, "message");
    const updated = updateDraft(root, made.id, { body: "changed" });
    assert.equal(updated?.channel, "email");
    assert.equal(getDraft(root, made.id)?.body, "changed");
    assert.equal(readActivity(root, 100, { kind: "draft-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
