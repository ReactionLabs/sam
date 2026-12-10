import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactNoDraft, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact noDraft grading (gap found 2026-12-07,
// hourly run 16:04 EST, proven in that run's research):
// rowToContact cast each stored row's JSON straight to
// Contact, so noDraft rode the fold ungraded while
// noDraft IS the one hard permission a contact record
// carries and every consumer reads it by truthiness.
// Beside one clean control, a contact stored with
// noDraft "false" (the string) read back raw through
// listContacts and draftBlockedFor BLOCKED the person -
// the stored intent inverted; 42, {}, and [] blocked
// the same way; 0, null, and an absent noDraft read
// back raw unnamed. The readers now grade every record
// they return (a real boolean passes, true and false
// both standing reads; shape only, never a value),
// after both doors' store-touch try closes, so a shape
// failure ledgers no contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-nodraft-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    ...over,
  } as Contact;
}

/** Rewrite the stored noDraft of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteNoDraft(root: string, noDraft: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (noDraft === undefined) delete rec.noDraft; else rec.noDraft = noDraft;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-nodraft-shape: the grade dies named on every misshapen flag", () => {
  for (const bad of ["false", "true", "", 42, 1, 0, null, undefined, {}, [], ["true"]]) {
    assert.throws(
      () => assertContactNoDraft(contactRow({ noDraft: bad })),
      /Contact noDraft is not a boolean/,
    );
  }
  for (const good of [true, false]) {
    assert.doesNotThrow(() => assertContactNoDraft(contactRow({ noDraft: good })));
  }
});

test("contact-nodraft-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactNoDraft(contactRow({ noDraft: "false" })),
    (error: unknown) => error instanceof Error && error.message === "Contact noDraft is not a boolean",
  );
});

test("contact-nodraft-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of ["false", 42, 0, null, undefined]) {
      rewriteNoDraft(root, bad);
      assert.throws(() => listContacts(root), /Contact noDraft is not a boolean/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact noDraft is not a boolean/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact noDraft is not a boolean/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-nodraft-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteNoDraft(root, "false");
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact noDraft is not a boolean/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact noDraft is not a boolean/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteNoDraft(root, false);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.noDraft, false);
    assert.equal(after?.note, "fine");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-nodraft-shape: the clean control and a real true still read exactly", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    assert.equal(created.noDraft, false);
    assert.equal(listContacts(root)[0]?.noDraft, false);
    assert.equal(getContact(root, "Shape Person")?.noDraft, false);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    rewriteNoDraft(root, true);
    assert.equal(listContacts(root)[0]?.noDraft, true);
    assert.equal(draftBlockedFor(root, "Shape Person")?.name, "shape-person");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
