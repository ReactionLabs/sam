import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactRelationship, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact relationship grading (gap found 2026-12-07,
// hourly run 23:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so relationship rode
// the fold ungraded beside the noDraft, name, display,
// note, createdAt, and updatedAt grades, while
// relationship IS who the person is to the owner, in
// the owner's own words only - renderPersonFile prints
// it verbatim as the person's "- Relationship:" line.
// Beside one clean control, a contact stored with
// relationship 42, "", " sam ", null, true, {}, [], or
// a 201-char string read back raw through listContacts,
// unnamed (a stored 42 rendered the page line as
// "- Relationship: 42"). The readers now grade every
// record they return (absent passes - a card never
// invents a relationship, so absence is the standing
// legitimate read for an optional field; a present
// value passes only as a string that is its own trim,
// 1 to 200 chars - the writers' shape), after both
// doors' store-touch try closes, so a shape failure
// ledgers no contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-relationship-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    relationship: "cousin",
    ...over,
  } as Contact;
}

/** Rewrite the stored relationship of the scratch
 *  root's one contact through raw SQL, the shape a
 *  pre-grade record or a hand edit leaves. The row key
 *  and the record's name field are untouched - only
 *  the record's own relationship field changes. */
function rewriteRelationship(root: string, relationship: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (relationship === undefined) delete rec.relationship; else rec.relationship = relationship;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-relationship-shape: the grade dies named on every misshapen relationship and passes absent", () => {
  for (const bad of [42, "", " sam ", "sam ", null, true, {}, [], ["cousin"], "x".repeat(201)]) {
    assert.throws(
      () => assertContactRelationship(contactRow({ relationship: bad })),
      /Contact relationship is not a valid contact relationship/,
    );
  }
  for (const good of ["cousin", "x".repeat(200), "stepdad's business partner"]) {
    assert.doesNotThrow(() => assertContactRelationship(contactRow({ relationship: good })));
  }
  assert.doesNotThrow(() => assertContactRelationship(contactRow({ relationship: undefined })));
});

test("contact-relationship-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactRelationship(contactRow({ relationship: 42 })),
    (error: unknown) => error instanceof Error && error.message === "Contact relationship is not a valid contact relationship",
  );
});

test("contact-relationship-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", relationship: "cousin" });
    for (const bad of [42, "", null, "x".repeat(201)]) {
      rewriteRelationship(root, bad);
      assert.throws(() => listContacts(root), /Contact relationship is not a valid contact relationship/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact relationship is not a valid contact relationship/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact relationship is not a valid contact relationship/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-relationship-shape: a stored misshape dies named at the render instead of serving as who the person is", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", relationship: "cousin" });
    rewriteRelationship(root, 42);
    assert.throws(() => writeAddressBook(root), /Contact relationship is not a valid contact relationship/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-relationship-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", relationship: "cousin" });
    rewriteRelationship(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact relationship is not a valid contact relationship/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact relationship is not a valid contact relationship/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteRelationship(root, "cousin");
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.equal(after?.relationship, "cousin");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-relationship-shape: the clean controls still read and render exactly, with and without a relationship", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine", relationship: "cousin" });
    assert.equal(listContacts(root)[0]?.relationship, "cousin");
    assert.equal(getContact(root, "Shape Person")?.relationship, created.relationship);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), /- Relationship: cousin/);
    const bare = upsertContact(root, { name: "Bare Person", note: "fine" });
    assert.equal(bare.relationship, undefined);
    assert.equal(getContact(root, "Bare Person")?.relationship, undefined);
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
