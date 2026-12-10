import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactSpecial, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact special grading (gap found 2026-12-08,
// hourly run 04:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so special rode the
// fold ungraded beside the noDraft, name, display,
// note, createdAt, updatedAt, relationship, email,
// phone, handles, and notes grades, while special IS
// the owner's inner-circle mark - every consumer reads
// it by truthiness (renderPersonFile prints the " ★"
// heading mark and the "★ Special: inner circle" line,
// renderAddressBookIndex prefixes "★ " and
// addressBookOrder sorts special people first, the
// contacts tool surface hands the model special:true).
// Beside one clean control, a contact stored with
// special 42, "false", "true", "", null, {}, [], 0, or
// 1 read back raw through listContacts, unnamed; the
// string "false" rendered the person MARKED SPECIAL -
// the stored intent inverted, the noDraft "false"
// class on an optional field. The readers now grade
// every record they return (absent passes - a card
// never invents an inner-circle mark, so absence is
// the standing legitimate read for an optional field;
// a present value passes only as a boolean, true and
// false both standing reads - the writers' shape:
// upsertContact stores !!input.special on both the
// create and patch paths, only when the input names
// the field), after both doors' store-touch try
// closes, so a shape failure ledgers no
// contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-special-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
    special: true,
    ...over,
  } as Contact;
}

/** Rewrite the stored special of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own special field changes. */
function rewriteSpecial(root: string, special: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (special === undefined) delete rec.special; else rec.special = special;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-special-shape: the grade dies named on every misshapen special and passes absent and both booleans", () => {
  for (const bad of [42, "false", "true", "", null, {}, [], 0, 1]) {
    assert.throws(
      () => assertContactSpecial(contactRow({ special: bad })),
      /Contact special is not a valid contact special/,
    );
  }
  for (const good of [true, false]) {
    assert.doesNotThrow(() => assertContactSpecial(contactRow({ special: good })));
  }
  assert.doesNotThrow(() => assertContactSpecial(contactRow({ special: undefined })));
});

test("contact-special-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactSpecial(contactRow({ special: "false" })),
    (error: unknown) => error instanceof Error && error.message === "Contact special is not a valid contact special",
  );
});

test("contact-special-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", special: true });
    for (const bad of [42, "false", null, {}]) {
      rewriteSpecial(root, bad);
      assert.throws(() => listContacts(root), /Contact special is not a valid contact special/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact special is not a valid contact special/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact special is not a valid contact special/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-special-shape: a stored misshape dies named at the render instead of marking the person special", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", special: true });
    for (const bad of ["false", 42]) {
      rewriteSpecial(root, bad);
      assert.throws(() => writeAddressBook(root), /Contact special is not a valid contact special/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-special-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", special: true });
    rewriteSpecial(root, "false");
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact special is not a valid contact special/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact special is not a valid contact special/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteSpecial(root, true);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.equal(after?.special, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-special-shape: the clean controls still read and render exactly, special, not special, and unmarked", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine", special: true });
    assert.equal(listContacts(root)[0]?.special, true);
    assert.equal(getContact(root, "Shape Person")?.special, created.special);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), /# Shape Person ★\n\n★ Special: inner circle/);
    const cleared = upsertContact(root, { name: "Plain Person", note: "fine", special: false });
    assert.equal(cleared.special, false);
    assert.equal(getContact(root, "Plain Person")?.special, false);
    const bare = upsertContact(root, { name: "Bare Person", note: "fine" });
    assert.equal(bare.special, undefined);
    assert.equal(getContact(root, "Bare Person")?.special, undefined);
    assert.equal(listContacts(root).length, 3);
    const book2 = writeAddressBook(root);
    assert.doesNotMatch(readFileSync(join(book2.dir, "plain-person.md"), "utf8"), /★/);
    assert.doesNotMatch(readFileSync(join(book2.dir, "bare-person.md"), "utf8"), /★/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
