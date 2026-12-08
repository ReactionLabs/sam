import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactLastMentionedAt, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact lastMentionedAt grading (gap found
// 2026-12-08, hourly run 06:04 EST): rowToContact cast
// each stored row's JSON straight to Contact, so
// lastMentionedAt rode the fold ungraded beside the
// noDraft, name, display, note, createdAt, updatedAt,
// relationship, email, phone, handles, notes, special,
// and firstMentionedAt grades, while lastMentionedAt
// IS the person's most recent day in SAM's memory
// (renderPersonFile prints its day slice as the
// "- Last mentioned:" line, falling back to updatedAt
// only on null/undefined, addressBookOrder sorts
// people by it, and the contacts tool surface slices
// it for the model). Beside one clean control, a
// contact stored with lastMentionedAt 42, "",
// "not-a-date", null, true, {}, [], or 0 read back raw
// through listContacts, unnamed; 42, true, and {}
// crashed renderPersonFile outright ("iso.slice is not
// a function"), and "not-a-date" printed verbatim as
// the last-mentioned day. The readers now grade every
// record they return (absent passes - a card never
// invents a last mention, so absence is the standing
// legitimate read for an optional field; a present
// value passes only as a string Date.parse reads to a
// finite time - the createdAt grade's shape: shape
// plus parseability, never a value ruling), after both
// doors' store-touch try closes, so a shape failure
// ledgers no contact-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-lastmentionedat-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
    lastMentionedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  } as Contact;
}

/** Rewrite the stored lastMentionedAt of the scratch
 *  root's one contact through raw SQL, the shape a
 *  pre-grade record or a hand edit leaves. The row key
 *  and the record's name field are untouched - only the
 *  record's own lastMentionedAt field changes. */
function rewriteLastMentionedAt(root: string, lastMentionedAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (lastMentionedAt === undefined) delete rec.lastMentionedAt; else rec.lastMentionedAt = lastMentionedAt;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-lastmentionedat-shape: the grade dies named on every misshapen lastMentionedAt and passes absent and valid stamps", () => {
  for (const bad of [42, "", "not-a-date", null, true, {}, [], 0]) {
    assert.throws(
      () => assertContactLastMentionedAt(contactRow({ lastMentionedAt: bad })),
      /Contact lastMentionedAt is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-01T00:00:00.000Z", "2026-12-01", "2020-01-01T12:00:00Z"]) {
    assert.doesNotThrow(() => assertContactLastMentionedAt(contactRow({ lastMentionedAt: good })));
  }
  assert.doesNotThrow(() => assertContactLastMentionedAt(contactRow({ lastMentionedAt: undefined })));
});

test("contact-lastmentionedat-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactLastMentionedAt(contactRow({ lastMentionedAt: "not-a-date" })),
    (error: unknown) => error instanceof Error && error.message === "Contact lastMentionedAt is not a valid timestamp",
  );
});

test("contact-lastmentionedat-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, "not-a-date", null, {}]) {
      rewriteLastMentionedAt(root, bad);
      assert.throws(() => listContacts(root), /Contact lastMentionedAt is not a valid timestamp/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact lastMentionedAt is not a valid timestamp/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact lastMentionedAt is not a valid timestamp/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-lastmentionedat-shape: a stored misshape dies named at the render instead of crashing it or serving as the last day", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    for (const bad of [42, "not-a-date"]) {
      rewriteLastMentionedAt(root, bad);
      assert.throws(() => writeAddressBook(root), /Contact lastMentionedAt is not a valid timestamp/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-lastmentionedat-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine" });
    const good = getContact(root, "Shape Person")?.lastMentionedAt;
    rewriteLastMentionedAt(root, 42);
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact lastMentionedAt is not a valid timestamp/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed" }), /Contact lastMentionedAt is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteLastMentionedAt(root, good);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.equal(after?.lastMentionedAt, good);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-lastmentionedat-shape: the clean controls still read and render exactly, stamped and unstamped", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine" });
    assert.equal(typeof created.lastMentionedAt, "string");
    assert.equal(listContacts(root)[0]?.lastMentionedAt, created.lastMentionedAt);
    assert.equal(getContact(root, "Shape Person")?.lastMentionedAt, created.lastMentionedAt);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), new RegExp("- Last mentioned: " + String(created.lastMentionedAt).slice(0, 10)));
    rewriteLastMentionedAt(root, undefined);
    const bare = getContact(root, "Shape Person");
    assert.equal(bare?.lastMentionedAt, undefined);
    const book2 = writeAddressBook(root);
    assert.match(readFileSync(join(book2.dir, "shape-person.md"), "utf8"), new RegExp("- Last mentioned: " + String(bare?.updatedAt).slice(0, 10)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
