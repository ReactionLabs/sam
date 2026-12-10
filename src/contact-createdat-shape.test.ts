import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactCreatedAt, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact createdAt grading (gap found 2026-12-07,
// hourly run 21:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so createdAt rode
// the fold ungraded beside the noDraft, name, display,
// and note grades, while createdAt IS the contact
// record's creation stamp - consumers parse and fall
// back on it, and upsertContact backfills
// firstMentionedAt FROM it. Beside one clean control,
// a contact stored with createdAt 42, "", "not-a-date",
// null, true, {}, [], or absent read back raw through
// listContacts, unnamed (a stored 42 parses through
// Date.parse to the year 2042). The readers now grade
// every record they return (a string Date.parse reads
// to a finite time passes - shape plus parseability,
// never a value ruling), after both doors' store-touch
// try closes, so a shape failure ledgers no
// contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-createdat-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    ...over,
  } as Contact;
}

/** Rewrite the stored createdAt of the scratch root's
 *  one contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own createdAt field changes. */
function rewriteCreatedAt(root: string, createdAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (createdAt === undefined) delete rec.createdAt; else rec.createdAt = createdAt;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-createdat-shape: the grade dies named on every misshapen createdAt", () => {
  for (const bad of [42, "", "not-a-date", null, true, {}, [], ["2026-12-07"], undefined]) {
    assert.throws(
      () => assertContactCreatedAt(contactRow({ createdAt: bad })),
      /Contact createdAt is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-07T00:00:00.000Z", "2026-12-07", "2020-01-01T12:00:00Z"]) {
    assert.doesNotThrow(() => assertContactCreatedAt(contactRow({ createdAt: good })));
  }
});

test("contact-createdat-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactCreatedAt(contactRow({ createdAt: 42 })),
    (error: unknown) => error instanceof Error && error.message === "Contact createdAt is not a valid timestamp",
  );
});

test("contact-createdat-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, "not-a-date", null, undefined]) {
      rewriteCreatedAt(root, bad);
      assert.throws(() => listContacts(root), /Contact createdAt is not a valid timestamp/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact createdAt is not a valid timestamp/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact createdAt is not a valid timestamp/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-createdat-shape: a stored misshape dies named at the render instead of serving as the person's stamp", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteCreatedAt(root, 42);
    assert.throws(() => writeAddressBook(root), /Contact createdAt is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-createdat-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteCreatedAt(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact createdAt is not a valid timestamp/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact createdAt is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteCreatedAt(root, created.createdAt);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.equal(after?.createdAt, created.createdAt);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-createdat-shape: the clean control still reads and renders exactly", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    assert.equal(listContacts(root)[0]?.createdAt, created.createdAt);
    assert.equal(getContact(root, "Shape Person")?.createdAt, created.createdAt);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
