import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactFirstMentionedAt, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact firstMentionedAt grading (gap found
// 2026-12-08, hourly run 05:04 EST): rowToContact cast
// each stored row's JSON straight to Contact, so
// firstMentionedAt rode the fold ungraded beside the
// noDraft, name, display, note, createdAt, updatedAt,
// relationship, email, phone, handles, notes, and
// special grades, while firstMentionedAt IS the
// person's first day in SAM's memory (renderPersonFile
// prints its day slice as the "- First mentioned:"
// line, falling back to createdAt only on
// null/undefined, and the contacts tool surface slices
// it for the model). Beside one clean control, a
// contact stored with firstMentionedAt 42, "",
// "not-a-date", null, true, {}, [], or 0 read back raw
// through listContacts, unnamed; 42, true, and {}
// crashed renderPersonFile outright ("iso.slice is not
// a function"), and "not-a-date" printed verbatim as
// the first-mentioned day. The readers now grade every
// record they return (absent passes - a card never
// invents a first mention, so absence is the standing
// legitimate read for an optional field; a present
// value passes only as a string Date.parse reads to a
// finite time - the createdAt grade's shape: shape
// plus parseability, never a value ruling), after both
// doors' store-touch try closes, so a shape failure
// ledgers no contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-firstmentionedat-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
    firstMentionedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  } as Contact;
}

/** Rewrite the stored firstMentionedAt of the scratch
 *  root's one contact through raw SQL, the shape a
 *  pre-grade record or a hand edit leaves. The row key
 *  and the record's name field are untouched - only the
 *  record's own firstMentionedAt field changes. */
function rewriteFirstMentionedAt(root: string, firstMentionedAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (firstMentionedAt === undefined) delete rec.firstMentionedAt; else rec.firstMentionedAt = firstMentionedAt;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-firstmentionedat-shape: the grade dies named on every misshapen firstMentionedAt and passes absent and valid stamps", () => {
  for (const bad of [42, "", "not-a-date", null, true, {}, [], 0]) {
    assert.throws(
      () => assertContactFirstMentionedAt(contactRow({ firstMentionedAt: bad })),
      /Contact firstMentionedAt is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-01T00:00:00.000Z", "2026-12-01", "2020-01-01T12:00:00Z"]) {
    assert.doesNotThrow(() => assertContactFirstMentionedAt(contactRow({ firstMentionedAt: good })));
  }
  assert.doesNotThrow(() => assertContactFirstMentionedAt(contactRow({ firstMentionedAt: undefined })));
});

test("contact-firstmentionedat-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactFirstMentionedAt(contactRow({ firstMentionedAt: "not-a-date" })),
    (error: unknown) => error instanceof Error && error.message === "Contact firstMentionedAt is not a valid timestamp",
  );
});

test("contact-firstmentionedat-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, "not-a-date", null, {}]) {
      rewriteFirstMentionedAt(root, bad);
      assert.throws(() => listContacts(root), /Contact firstMentionedAt is not a valid timestamp/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact firstMentionedAt is not a valid timestamp/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact firstMentionedAt is not a valid timestamp/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-firstmentionedat-shape: a stored misshape dies named at the render instead of crashing it or serving as the first day", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, "not-a-date"]) {
      rewriteFirstMentionedAt(root, bad);
      assert.throws(() => writeAddressBook(root), /Contact firstMentionedAt is not a valid timestamp/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-firstmentionedat-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    const good = getContact(root, "Shape Person")?.firstMentionedAt;
    rewriteFirstMentionedAt(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact firstMentionedAt is not a valid timestamp/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact firstMentionedAt is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteFirstMentionedAt(root, good);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.equal(after?.firstMentionedAt, good);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-firstmentionedat-shape: the clean controls still read and render exactly, stamped and unstamped", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    assert.equal(typeof created.firstMentionedAt, "string");
    assert.equal(listContacts(root)[0]?.firstMentionedAt, created.firstMentionedAt);
    assert.equal(getContact(root, "Shape Person")?.firstMentionedAt, created.firstMentionedAt);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), new RegExp("- First mentioned: " + String(created.firstMentionedAt).slice(0, 10)));
    rewriteFirstMentionedAt(root, undefined);
    const bare = getContact(root, "Shape Person");
    assert.equal(bare?.firstMentionedAt, undefined);
    const book2 = writeAddressBook(root);
    assert.match(readFileSync(join(book2.dir, "shape-person.md"), "utf8"), new RegExp("- First mentioned: " + String(bare?.createdAt).slice(0, 10)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
