import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactHandles, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact handles grading (gap found 2026-12-08,
// hourly run 02:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so handles rode the
// fold ungraded beside the noDraft, name, display,
// note, createdAt, updatedAt, relationship, email, and
// phone grades, while handles ARE the person's public
// identities as the owner recorded them -
// renderPersonFile prints them joined verbatim as the
// person's "- Handles:" line. Beside one clean
// control, a contact stored with handles 42, "@shape",
// "", null, true, {}, [], ["@ok", 42], [" @untrimmed"],
// [""], a 121-char entry, or 11 entries read back raw
// through listContacts, unnamed (a mixed array rendered
// the page line as "- Handles: @ok, 42", and a bare
// string crashed writeAddressBook with a raw
// "contact.handles.join is not a function" TypeError).
// The readers now grade every record they return
// (absent passes - a card never invents a handle, so
// absence is the standing legitimate read for an
// optional field; a present value passes only as an
// array of 1 to 10 strings, each its own trim, 1 to
// 120 chars - the writers' shape), after both doors'
// store-touch try closes, so a shape failure ledgers
// no contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-handles-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
    handles: ["@shape"],
    ...over,
  } as Contact;
}

/** Rewrite the stored handles of the scratch root's one
 *  contact through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row key and the
 *  record's name field are untouched - only the
 *  record's own handles field changes. */
function rewriteHandles(root: string, handles: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (handles === undefined) delete rec.handles; else rec.handles = handles;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-handles-shape: the grade dies named on every misshapen handles and passes absent", () => {
  for (const bad of [42, "@shape", "", null, true, {}, [], ["@ok", 42], ["@ok", null], [" @untrimmed"], ["untrimmed "], [""], ["x".repeat(121)], Array.from({ length: 11 }, (_, i) => "@h" + i)]) {
    assert.throws(
      () => assertContactHandles(contactRow({ handles: bad })),
      /Contact handles is not a valid contact handles/,
    );
  }
  for (const good of [["@shape"], ["@shape", "shape on Instagram"], ["x".repeat(120)], Array.from({ length: 10 }, (_, i) => "@h" + i)]) {
    assert.doesNotThrow(() => assertContactHandles(contactRow({ handles: good })));
  }
  assert.doesNotThrow(() => assertContactHandles(contactRow({ handles: undefined })));
});

test("contact-handles-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactHandles(contactRow({ handles: ["@ok", 42] })),
    (error: unknown) => error instanceof Error && error.message === "Contact handles is not a valid contact handles",
  );
});

test("contact-handles-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", handles: ["@shape"] });
    for (const bad of [42, "@shape", [], ["@ok", 42]]) {
      rewriteHandles(root, bad);
      assert.throws(() => listContacts(root), /Contact handles is not a valid contact handles/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact handles is not a valid contact handles/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact handles is not a valid contact handles/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-handles-shape: a stored misshape dies named at the render instead of serving as the person's handles or crashing it", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", handles: ["@shape"] });
    for (const bad of ["@shape", ["@ok", 42]]) {
      rewriteHandles(root, bad);
      assert.throws(() => writeAddressBook(root), /Contact handles is not a valid contact handles/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-handles-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", handles: ["@shape"] });
    rewriteHandles(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact handles is not a valid contact handles/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact handles is not a valid contact handles/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteHandles(root, ["@shape"]);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.deepEqual(after?.handles, ["@shape"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-handles-shape: the clean controls still read and render exactly, with and without handles", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine", handles: ["@shape", "shape on Instagram"] });
    assert.deepEqual(listContacts(root)[0]?.handles, ["@shape", "shape on Instagram"]);
    assert.deepEqual(getContact(root, "Shape Person")?.handles, created.handles);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), /- Handles: @shape, shape on Instagram/);
    const bare = upsertContact(root, { name: "Bare Person", note: "fine" });
    assert.equal(bare.handles, undefined);
    assert.equal(getContact(root, "Bare Person")?.handles, undefined);
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
