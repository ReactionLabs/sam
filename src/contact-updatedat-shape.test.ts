import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactUpdatedAt, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact updatedAt grading (gap found 2026-12-07,
// hourly run 22:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so updatedAt rode
// the fold ungraded beside the noDraft, name, display,
// note, and createdAt grades, while updatedAt IS the
// contact record's recency stamp - addressBookOrder's
// stamp chain sorts every people surface on it and
// renderPersonFile prints its day slice as the
// person's Last mentioned line. Beside one clean
// control, a contact stored with updatedAt 42, "",
// "not-a-date", null, true, {}, [], or absent read
// back raw through listContacts, unnamed (a stored 42
// parses through Date.parse to the year 2042, so a
// misshapen record would sort as the most recently
// touched person on every surface). The readers now grade
// every record they return (a string Date.parse reads
// to a finite time passes - shape plus parseability,
// never a value ruling), after both doors' store-touch
// try closes, so a shape failure ledgers no
// contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-updatedat-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    ...over,
  } as Contact;
}

/** Rewrite the stored updatedAt of the scratch root's
 *  one contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own updatedAt field changes. */
function rewriteUpdatedAt(root: string, updatedAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (updatedAt === undefined) delete rec.updatedAt; else rec.updatedAt = updatedAt;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-updatedat-shape: the grade dies named on every misshapen updatedAt", () => {
  for (const bad of [42, "", "not-a-date", null, true, {}, [], ["2026-12-07"], undefined]) {
    assert.throws(
      () => assertContactUpdatedAt(contactRow({ updatedAt: bad })),
      /Contact updatedAt is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-07T00:00:00.000Z", "2026-12-07", "2020-01-01T12:00:00Z"]) {
    assert.doesNotThrow(() => assertContactUpdatedAt(contactRow({ updatedAt: good })));
  }
});

test("contact-updatedat-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactUpdatedAt(contactRow({ updatedAt: 42 })),
    (error: unknown) => error instanceof Error && error.message === "Contact updatedAt is not a valid timestamp",
  );
});

test("contact-updatedat-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, "not-a-date", null, undefined]) {
      rewriteUpdatedAt(root, bad);
      assert.throws(() => listContacts(root), /Contact updatedAt is not a valid timestamp/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact updatedAt is not a valid timestamp/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact updatedAt is not a valid timestamp/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-updatedat-shape: a stored misshape dies named at the render instead of serving as the person's stamp", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteUpdatedAt(root, 42);
    assert.throws(() => writeAddressBook(root), /Contact updatedAt is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-updatedat-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteUpdatedAt(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact updatedAt is not a valid timestamp/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact updatedAt is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteUpdatedAt(root, created.updatedAt);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.equal(after?.updatedAt, created.updatedAt);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-updatedat-shape: the clean control still reads and renders exactly", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    assert.equal(listContacts(root)[0]?.updatedAt, created.updatedAt);
    assert.equal(getContact(root, "Shape Person")?.updatedAt, created.updatedAt);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
