import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactEmail, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact email grading (gap found 2026-12-08,
// hourly run 00:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so email rode the
// fold ungraded beside the noDraft, name, display,
// note, createdAt, updatedAt, and relationship grades,
// while email IS the person's address as the owner
// recorded it - renderPersonFile prints it verbatim as
// the person's "- Email:" line. Beside one clean
// control, a contact stored with email 42, "",
// " sam@example.com ", null, true, {}, [], or a
// 201-char string read back raw through listContacts,
// unnamed (a stored 42 rendered the page line as
// "- Email: 42"). The readers now grade every record
// they return (absent passes - a card never invents an
// address, so absence is the standing legitimate read
// for an optional field; a present value passes only
// as a string that is its own trim, 1 to 200 chars -
// the writers' shape), after both doors' store-touch
// try closes, so a shape failure ledgers no
// contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-email-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
    email: "person@example.com",
    ...over,
  } as Contact;
}

/** Rewrite the stored email of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own email field changes. */
function rewriteEmail(root: string, email: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (email === undefined) delete rec.email; else rec.email = email;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-email-shape: the grade dies named on every misshapen email and passes absent", () => {
  for (const bad of [42, "", " sam@example.com ", "sam@example.com ", null, true, {}, [], ["person@example.com"], "x".repeat(201)]) {
    assert.throws(
      () => assertContactEmail(contactRow({ email: bad })),
      /Contact email is not a valid contact email/,
    );
  }
  for (const good of ["person@example.com", "x".repeat(200), "a@b.co"]) {
    assert.doesNotThrow(() => assertContactEmail(contactRow({ email: good })));
  }
  assert.doesNotThrow(() => assertContactEmail(contactRow({ email: undefined })));
});

test("contact-email-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactEmail(contactRow({ email: 42 })),
    (error: unknown) => error instanceof Error && error.message === "Contact email is not a valid contact email",
  );
});

test("contact-email-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", email: "person@example.com" });
    for (const bad of [42, "", null, "x".repeat(201)]) {
      rewriteEmail(root, bad);
      assert.throws(() => listContacts(root), /Contact email is not a valid contact email/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact email is not a valid contact email/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact email is not a valid contact email/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-email-shape: a stored misshape dies named at the render instead of serving as the person's address", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", email: "person@example.com" });
    rewriteEmail(root, 42);
    assert.throws(() => writeAddressBook(root), /Contact email is not a valid contact email/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-email-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", email: "person@example.com" });
    rewriteEmail(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact email is not a valid contact email/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact email is not a valid contact email/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteEmail(root, "person@example.com");
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.equal(after?.email, "person@example.com");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-email-shape: the clean controls still read and render exactly, with and without an email", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine", email: "person@example.com" });
    assert.equal(listContacts(root)[0]?.email, "person@example.com");
    assert.equal(getContact(root, "Shape Person")?.email, created.email);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), /- Email: person@example\.com/);
    const bare = upsertContact(root, { name: "Bare Person", note: "fine" });
    assert.equal(bare.email, undefined);
    assert.equal(getContact(root, "Bare Person")?.email, undefined);
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
