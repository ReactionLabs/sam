import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactName, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact name grading (gap found 2026-12-07, hourly
// run 17:04 EST, proven in that run's research; built
// 2026-12-07, hourly run 18:04 EST): rowToContact cast
// each stored row's JSON straight to Contact, so name
// rode the fold ungraded beside the noDraft grade,
// while name IS the contact record's identity token -
// the row key is the slug, the registry doors name
// records by it, and writeAddressBook builds each
// person's file path from it. Beside one clean control,
// a contact stored with name 42, "", " sam", null,
// true, {}, [], or absent read back raw through
// listContacts and getContact, unnamed; and a contact
// stored with name "../escape" read back raw and
// writeAddressBook wrote escape.md outside the
// address-book directory, into .sam/ itself. The
// readers now grade every record they return (a
// non-empty string that is its own trim, carries no
// path separator, and is not a dot segment passes -
// the mini id grade's union of the writers' shapes
// plus the refusal the render path itself demands;
// shape only, never a value), after both doors'
// store-touch
// try closes, so a shape failure ledgers no
// contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-name-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    ...over,
  } as Contact;
}

/** Rewrite the stored name of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key (the
 *  slug the doors look up by) is untouched - only the
 *  record's own name field changes. */
function rewriteName(root: string, name: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (name === undefined) delete rec.name; else rec.name = name;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-name-shape: the grade dies named on every misshapen name", () => {
  for (const bad of [42, "", " sam", "sam ", "  ", null, true, {}, [], ["sam"], undefined, "../escape", "a/b", "a\\b", ".", ".."]) {
    assert.throws(
      () => assertContactName(contactRow({ name: bad })),
      /Contact name is not a valid contact name/,
    );
  }
  for (const good of ["shape-person", "sam", "a b", "x".repeat(64)]) {
    assert.doesNotThrow(() => assertContactName(contactRow({ name: good })));
  }
});

test("contact-name-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactName(contactRow({ name: "../escape" })),
    (error: unknown) => error instanceof Error && error.message === "Contact name is not a valid contact name",
  );
});

test("contact-name-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, "", " sam", null, undefined]) {
      rewriteName(root, bad);
      assert.throws(() => listContacts(root), /Contact name is not a valid contact name/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact name is not a valid contact name/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact name is not a valid contact name/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-name-shape: a stored ../escape dies named at the render instead of writing outside the Address Book", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteName(root, "../escape");
    assert.throws(() => writeAddressBook(root), /Contact name is not a valid contact name/);
    assert.equal(existsSync(join(root, ".sam", "escape.md")), false);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-name-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteName(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact name is not a valid contact name/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact name is not a valid contact name/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteName(root, "shape-person");
    const after = getContact(root, "Shape Person");
    assert.equal(after?.name, "shape-person");
    assert.equal(after?.note, "fine");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-name-shape: the clean control still reads and renders exactly", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    assert.equal(created.name, "shape-person");
    assert.equal(listContacts(root)[0]?.name, "shape-person");
    assert.equal(getContact(root, "Shape Person")?.name, "shape-person");
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
