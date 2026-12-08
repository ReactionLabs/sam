import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactNote, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact note grading (gap found 2026-12-07, hourly
// run 20:04 EST): rowToContact cast each stored row's
// JSON straight to Contact, so note rode the fold
// ungraded beside the noDraft, name, and display
// grades, while note IS the owner's standing
// permission words for the person - renderPersonFile
// prints it verbatim under "## Permission note".
// Beside one clean control, a contact stored with
// note 42, null, true, {}, [], an untrimmed string, a
// 2001-char string, or absent read back raw through
// listContacts and getContact, unnamed; a stored 42
// rendered the page's permission section as "42" (an
// object renders "[object Object]"). The readers now
// grade every record they return (a string that is
// its own trim, at most 2000 chars, passes - the
// writers' shape, the empty string being the standing
// no-note read; shape only, never a value), after
// both doors' store-touch try closes, so a shape
// failure ledgers no contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-note-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    ...over,
  } as Contact;
}

/** Rewrite the stored note of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own note field changes. */
function rewriteNote(root: string, note: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (note === undefined) delete rec.note; else rec.note = note;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-note-shape: the grade dies named on every misshapen note", () => {
  for (const bad of [42, " sam", "sam ", null, true, {}, [], ["sam"], undefined, "x".repeat(2001), "x".repeat(5000)]) {
    assert.throws(
      () => assertContactNote(contactRow({ note: bad })),
      /Contact note is not a valid contact note/,
    );
  }
  for (const good of ["", "fine", "never draft after 9pm", "x".repeat(2000)]) {
    assert.doesNotThrow(() => assertContactNote(contactRow({ note: good })));
  }
});

test("contact-note-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactNote(contactRow({ note: 42 })),
    (error: unknown) => error instanceof Error && error.message === "Contact note is not a valid contact note",
  );
});

test("contact-note-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, null, undefined, " padded "]) {
      rewriteNote(root, bad);
      assert.throws(() => listContacts(root), /Contact note is not a valid contact note/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact note is not a valid contact note/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact note is not a valid contact note/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-note-shape: a stored misshape dies named at the render instead of printing as the permission note", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteNote(root, 42);
    assert.throws(() => writeAddressBook(root), /Contact note is not a valid contact note/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-note-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteNote(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact note is not a valid contact note/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact note is not a valid contact note/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteNote(root, "fine");
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-note-shape: the clean control still reads and renders exactly", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    assert.equal(created.note, "fine");
    assert.equal(listContacts(root)[0]?.note, "fine");
    assert.equal(getContact(root, "Shape Person")?.note, "fine");
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
