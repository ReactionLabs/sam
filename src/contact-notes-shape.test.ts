import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactNotes, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact notes grading (gap found 2026-12-08,
// hourly run 03:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so notes rode the
// fold ungraded beside the noDraft, name, display,
// note, createdAt, updatedAt, relationship, email,
// phone, and handles grades, while notes ARE the
// facts SAM learned about the person -
// renderPersonFile prints each one verbatim as a "- "
// fact line under the person's "## Notes" heading.
// Beside one clean control, a contact stored with
// notes 42, "bare fact", "", null, true, {}, [],
// ["ok fact", 42], [" untrimmed"], [""], a 1001-char
// entry, or 101 entries read back raw through
// listContacts, unnamed (a bare string rendered the
// person's page as one fact line per character, and a
// mixed array rendered "- 42" as a learned fact). The
// readers now grade every record they return (absent
// passes - a card never invents a fact, so absence is
// the standing legitimate read for an optional field;
// a present value passes only as an array of 1 to 100
// strings, each its own trim, 1 to 1000 chars - the
// writers' shape), after both doors' store-touch try
// closes, so a shape failure ledgers no
// contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-notes-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
    notes: ["likes tea"],
    ...over,
  } as Contact;
}

/** Rewrite the stored notes of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own notes field changes. */
function rewriteNotes(root: string, notes: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (notes === undefined) delete rec.notes; else rec.notes = notes;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-notes-shape: the grade dies named on every misshapen notes and passes absent", () => {
  for (const bad of [42, "bare fact", "", null, true, {}, [], ["ok fact", 42], ["ok fact", null], [" untrimmed"], ["untrimmed "], [""], ["x".repeat(1001)], Array.from({ length: 101 }, (_, i) => "fact " + i)]) {
    assert.throws(
      () => assertContactNotes(contactRow({ notes: bad })),
      /Contact notes is not a valid contact notes/,
    );
  }
  for (const good of [["likes tea"], ["likes tea", "runs on Tuesdays"], ["x".repeat(1000)], Array.from({ length: 100 }, (_, i) => "fact " + i)]) {
    assert.doesNotThrow(() => assertContactNotes(contactRow({ notes: good })));
  }
  assert.doesNotThrow(() => assertContactNotes(contactRow({ notes: undefined })));
});

test("contact-notes-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactNotes(contactRow({ notes: ["ok fact", 42] })),
    (error: unknown) => error instanceof Error && error.message === "Contact notes is not a valid contact notes",
  );
});

test("contact-notes-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", notes: ["likes tea"] });
    for (const bad of [42, "bare fact", [], ["ok fact", 42]]) {
      rewriteNotes(root, bad);
      assert.throws(() => listContacts(root), /Contact notes is not a valid contact notes/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact notes is not a valid contact notes/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact notes is not a valid contact notes/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-notes-shape: a stored misshape dies named at the render instead of serving as the person's facts", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", notes: ["likes tea"] });
    for (const bad of ["bare fact", ["ok fact", 42]]) {
      rewriteNotes(root, bad);
      assert.throws(() => writeAddressBook(root), /Contact notes is not a valid contact notes/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-notes-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", notes: ["likes tea"] });
    rewriteNotes(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact notes is not a valid contact notes/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact notes is not a valid contact notes/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteNotes(root, ["likes tea"]);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.deepEqual(after?.notes, ["likes tea"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-notes-shape: the clean controls still read and render exactly, with and without notes", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine", notes: ["likes tea", "runs on Tuesdays"] });
    assert.deepEqual(listContacts(root)[0]?.notes, ["likes tea", "runs on Tuesdays"]);
    assert.deepEqual(getContact(root, "Shape Person")?.notes, created.notes);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), /## Notes\n\n- likes tea\n- runs on Tuesdays/);
    const bare = upsertContact(root, { name: "Bare Person", note: "fine" });
    assert.equal(bare.notes, undefined);
    assert.equal(getContact(root, "Bare Person")?.notes, undefined);
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
