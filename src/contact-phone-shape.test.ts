import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactPhone, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact phone grading (gap found 2026-12-08,
// hourly run 01:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so phone rode the
// fold ungraded beside the noDraft, name, display,
// note, createdAt, updatedAt, relationship, and email
// grades, while phone IS the person's number as the
// owner recorded it - renderPersonFile prints it
// verbatim as the person's "- Phone:" line. Beside one
// clean control, a contact stored with phone 42, "",
// " 555-0100 ", null, true, {}, [], or a 61-char string
// read back raw through listContacts, unnamed (a
// stored 42 rendered the page line as "- Phone: 42").
// The readers now grade every record they return
// (absent passes - a card never invents a number, so
// absence is the standing legitimate read for an
// optional field; a present value passes only as a
// string that is its own trim, 1 to 60 chars - the
// writers' shape), after both doors' store-touch try
// closes, so a shape failure ledgers no
// contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-phone-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
    phone: "555-0100",
    ...over,
  } as Contact;
}

/** Rewrite the stored phone of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own phone field changes. */
function rewritePhone(root: string, phone: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (phone === undefined) delete rec.phone; else rec.phone = phone;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-phone-shape: the grade dies named on every misshapen phone and passes absent", () => {
  for (const bad of [42, "", " 555-0100 ", "555-0100 ", null, true, {}, [], ["555-0100"], "x".repeat(61)]) {
    assert.throws(
      () => assertContactPhone(contactRow({ phone: bad })),
      /Contact phone is not a valid contact phone/,
    );
  }
  for (const good of ["555-0100", "+1 (813) 555-0100", "x".repeat(60)]) {
    assert.doesNotThrow(() => assertContactPhone(contactRow({ phone: good })));
  }
  assert.doesNotThrow(() => assertContactPhone(contactRow({ phone: undefined })));
});

test("contact-phone-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactPhone(contactRow({ phone: 42 })),
    (error: unknown) => error instanceof Error && error.message === "Contact phone is not a valid contact phone",
  );
});

test("contact-phone-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", phone: "555-0100" });
    for (const bad of [42, "", null, "x".repeat(61)]) {
      rewritePhone(root, bad);
      assert.throws(() => listContacts(root), /Contact phone is not a valid contact phone/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact phone is not a valid contact phone/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact phone is not a valid contact phone/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-phone-shape: a stored misshape dies named at the render instead of serving as the person's number", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", phone: "555-0100" });
    rewritePhone(root, 42);
    assert.throws(() => writeAddressBook(root), /Contact phone is not a valid contact phone/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-phone-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", phone: "555-0100" });
    rewritePhone(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact phone is not a valid contact phone/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact phone is not a valid contact phone/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewritePhone(root, "555-0100");
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.equal(after?.phone, "555-0100");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-phone-shape: the clean controls still read and render exactly, with and without a phone", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine", phone: "555-0100" });
    assert.equal(listContacts(root)[0]?.phone, "555-0100");
    assert.equal(getContact(root, "Shape Person")?.phone, created.phone);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), /- Phone: 555-0100/);
    const bare = upsertContact(root, { name: "Bare Person", note: "fine" });
    assert.equal(bare.phone, undefined);
    assert.equal(getContact(root, "Bare Person")?.phone, undefined);
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
