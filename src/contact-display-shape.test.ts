import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactDisplay, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact display grading (gap found 2026-12-07,
// hourly run 19:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so display rode the
// fold ungraded beside the noDraft and name grades,
// while display IS the person's human-facing heading -
// renderPersonFile heads the Address Book page with
// it, renderAddressBookIndex prints it bold, and
// addressBookOrder sorts on it. Beside one clean
// control, a contact stored with display 42, "", " sam",
// null, true, {}, [], or absent read back raw through
// listContacts and getContact, unnamed; a stored 42
// rendered the page head "# 42"; and a 500-char display
// read back raw past the writers' 120 cap. The readers
// now grade every record they return (a string that is
// its own trim, 1 to 120 chars, passes - the writers'
// shape; shape only, never a value), after both doors'
// store-touch try closes, so a shape failure ledgers
// no contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-display-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    ...over,
  } as Contact;
}

/** Rewrite the stored display of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own display field changes. */
function rewriteDisplay(root: string, display: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (display === undefined) delete rec.display; else rec.display = display;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-display-shape: the grade dies named on every misshapen display", () => {
  for (const bad of [42, "", " sam", "sam ", "  ", null, true, {}, [], ["sam"], undefined, "x".repeat(121), "x".repeat(500)]) {
    assert.throws(
      () => assertContactDisplay(contactRow({ display: bad })),
      /Contact display is not a valid contact display/,
    );
  }
  for (const good of ["Shape Person", "sam", "A B", "x".repeat(120)]) {
    assert.doesNotThrow(() => assertContactDisplay(contactRow({ display: good })));
  }
});

test("contact-display-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactDisplay(contactRow({ display: 42 })),
    (error: unknown) => error instanceof Error && error.message === "Contact display is not a valid contact display",
  );
});

test("contact-display-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, "", " sam", null, undefined]) {
      rewriteDisplay(root, bad);
      assert.throws(() => listContacts(root), /Contact display is not a valid contact display/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact display is not a valid contact display/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact display is not a valid contact display/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-display-shape: a stored misshape dies named at the render instead of heading the page", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteDisplay(root, 42);
    assert.throws(() => writeAddressBook(root), /Contact display is not a valid contact display/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-display-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    rewriteDisplay(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact display is not a valid contact display/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact display is not a valid contact display/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteDisplay(root, "Shape Person");
    const after = getContact(root, "Shape Person");
    assert.equal(after?.display, "Shape Person");
    assert.equal(after?.note, "fine");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-display-shape: the clean control still reads and renders exactly", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    assert.equal(created.display, "Shape Person");
    assert.equal(listContacts(root)[0]?.display, "Shape Person");
    assert.equal(getContact(root, "Shape Person")?.display, "Shape Person");
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
