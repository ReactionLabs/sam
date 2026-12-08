import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertContactSourceChats, draftBlockedFor, getContact, listContacts, updateContact, upsertContact, writeAddressBook, type Contact } from "./contacts.js";
import { openDatabase } from "./sqlite.js";

// Contact sourceChats grading (gap found 2026-12-08,
// hourly run 07:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so sourceChats rode
// the fold ungraded beside the noDraft, name, display,
// note, createdAt, updatedAt, relationship, email,
// phone, handles, notes, special, firstMentionedAt,
// and lastMentionedAt grades, while sourceChats IS
// the person's provenance in SAM's memory
// (renderPersonFile prints it as the "- Source chats:"
// line, and upsertContact's patch path folds the
// stored list into a Set, adds the new chat, and keeps
// the last 20). Beside one clean control, a contact
// stored with sourceChats 42, "chat-bbb", "", null,
// true, {}, [], ["chat-a", 42], [""], or 21 entries
// read back raw through listContacts, unnamed; the
// bare string crashed renderPersonFile outright
// ("contact.sourceChats.join is not a function"), the
// mixed array rendered "- Source chats: chat-a, 42"
// (a number served as a chat id), and a patch over
// the stored bare string "chat-xyz" exploded it into
// ["c","h","a","t","-","x","y","z","chat-new"] - the
// Set dedupe iterated the string's characters. The
// readers now grade every record they return (absent
// passes - a card never invents a source chat, so
// absence is the standing legitimate read for an
// optional field; a present value passes only as an
// array of 1 to 20 strings, each at least 1 char -
// the writers' shape: create stores [sourceChat],
// patch stores the deduped Set capped at slice(-20)),
// after both doors' store-touch try closes, so a
// shape failure ledgers no contact-failed line of its
// own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-contact-sourcechats-shape-"));
}

function contactRow(over: Record<string, unknown> = {}): Contact {
  return {
    name: "shape-person", display: "Shape Person", note: "", noDraft: false,
    createdAt: "2026-12-08T00:00:00.000Z", updatedAt: "2026-12-08T00:00:00.000Z",
    sourceChats: ["chat-aaa"],
    ...over,
  } as Contact;
}

/** Rewrite the stored sourceChats of the scratch
 *  root's one contact through raw SQL, the shape a
 *  pre-grade record or a hand edit leaves. The row key
 *  and the record's name field are untouched - only the
 *  record's own sourceChats field changes. */
function rewriteSourceChats(root: string, sourceChats: unknown): void {
  const db = openDatabase(join(root, ".sam", "contacts.db"));
  try {
    const row = db.prepare("SELECT name, data FROM contacts").get() as { name: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (sourceChats === undefined) delete rec.sourceChats; else rec.sourceChats = sourceChats;
    db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(rec), row.name);
  } finally { db.close(); }
}

test("contact-sourcechats-shape: the grade dies named on every misshapen sourceChats and passes absent and valid lists", () => {
  for (const bad of [42, "chat-bbb", "", null, true, {}, [], ["chat-a", 42], [""], Array.from({ length: 21 }, (_, i) => "chat-" + i)]) {
    assert.throws(
      () => assertContactSourceChats(contactRow({ sourceChats: bad })),
      /Contact sourceChats is not a valid contact sourceChats/,
    );
  }
  for (const good of [["chat-a"], ["chat-a", "chat-b"], Array.from({ length: 20 }, (_, i) => "chat-" + i)]) {
    assert.doesNotThrow(() => assertContactSourceChats(contactRow({ sourceChats: good })));
  }
  assert.doesNotThrow(() => assertContactSourceChats(contactRow({ sourceChats: undefined })));
});

test("contact-sourcechats-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertContactSourceChats(contactRow({ sourceChats: "zzz-secret-source" })),
    (error: unknown) => error instanceof Error && error.message === "Contact sourceChats is not a valid contact sourceChats",
  );
});

test("contact-sourcechats-shape: misshapen rows die named at both read doors and ledger no contact-failed line of their own", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", sourceChat: "chat-aaa" });
    for (const bad of [42, "chat-bbb", null, ["chat-a", 42]]) {
      rewriteSourceChats(root, bad);
      assert.throws(() => listContacts(root), /Contact sourceChats is not a valid contact sourceChats/);
      assert.throws(() => getContact(root, "Shape Person"), /Contact sourceChats is not a valid contact sourceChats/);
      assert.throws(() => draftBlockedFor(root, "Shape Person"), /Contact sourceChats is not a valid contact sourceChats/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-sourcechats-shape: a stored misshape dies named at the render instead of crashing it or serving as provenance", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", sourceChat: "chat-aaa" });
    for (const bad of ["chat-bbb", ["chat-a", 42]]) {
      rewriteSourceChats(root, bad);
      assert.throws(() => writeAddressBook(root), /Contact sourceChats is not a valid contact sourceChats/);
    }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-sourcechats-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    upsertContact(root, { name: "Shape Person", note: "fine", sourceChat: "chat-aaa" });
    const good = getContact(root, "Shape Person")?.sourceChats;
    rewriteSourceChats(root, "chat-xyz");
    assert.throws(() => updateContact(root, "Shape Person", { note: "changed" }), /Contact sourceChats is not a valid contact sourceChats/);
    assert.throws(() => upsertContact(root, { name: "Shape Person", note: "changed", sourceChat: "chat-new" }), /Contact sourceChats is not a valid contact sourceChats/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" }).length, 0);
    rewriteSourceChats(root, good);
    const after = getContact(root, "Shape Person");
    assert.equal(after?.note, "fine");
    assert.deepEqual(after?.sourceChats, ["chat-aaa"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact-sourcechats-shape: the clean controls still read and render exactly, stamped and unstamped", () => {
  const root = scratch();
  try {
    const created = upsertContact(root, { name: "Shape Person", note: "fine", sourceChat: "chat-aaa" });
    assert.deepEqual(created.sourceChats, ["chat-aaa"]);
    assert.deepEqual(listContacts(root)[0]?.sourceChats, ["chat-aaa"]);
    assert.deepEqual(getContact(root, "Shape Person")?.sourceChats, ["chat-aaa"]);
    assert.equal(draftBlockedFor(root, "Shape Person"), null);
    const patched = upsertContact(root, { name: "Shape Person", sourceChat: "chat-bbb" });
    assert.deepEqual(patched.sourceChats, ["chat-aaa", "chat-bbb"]);
    const book = writeAddressBook(root);
    assert.equal(book.people, 1);
    assert.equal(existsSync(join(book.dir, "shape-person.md")), true);
    assert.match(readFileSync(join(book.dir, "shape-person.md"), "utf8"), /- Source chats: chat-aaa, chat-bbb/);
    rewriteSourceChats(root, undefined);
    const bare = getContact(root, "Shape Person");
    assert.equal(bare?.sourceChats, undefined);
    const book2 = writeAddressBook(root);
    assert.doesNotMatch(readFileSync(join(book2.dir, "shape-person.md"), "utf8"), /- Source chats:/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
