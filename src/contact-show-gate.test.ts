import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contactShowBlocker, findContactForShow, getContact, listContacts, upsertContact } from "./contacts.js";

// The contact gate for the show door: contacts are added
// by display name, listed and ledgered by slug, and its
// sibling `sam contacts remove <name>` already resolves
// through findContact (throwing contactRemoveBlocker, the
// ONE source naming the registry with a fold correction),
// but `sam contacts show <name>` rode getContact raw, so
// an unknown name - or a real name typed folded without
// its separator ("JohnnyDavis" for the slug johnny-davis)
// - printed a bare null and exited 0, naming nothing, at
// the door the owner uses to read back one person's
// Address Book entry (their permission note, their
// no-drafts mark, their facts - P12). A bare null cannot
// tell a wrong name from a removed person from an empty
// Address Book. The registry the blocker names is the
// contacts themselves, each described ONLY by slug - a
// contact's note, email, phone, handles, and facts never
// enter a refusal (the show itself, on a resolvable name,
// is the one place the full entry is the point). The CLI
// show door now resolves through findContactForShow
// (throwing contactShowBlocker, the ONE source over the
// Address Book registry, shared with the remove door
// through contactRegistryBlocker so the two doors can
// never drift); getContact keeps its null contract (null
// on a miss) for internal callers - the store seam stays
// permissive by design.

function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "sam-contact-show-gate-"));
  upsertContact(root, { name: "Johnny Davis", note: "Texts are fine", email: "johnny@example.test" });
  upsertContact(root, { name: "Cy B", note: "Reviewer" });
  return root;
}

test("contact show gate: a name the door's slug rule resolves reads no blocker and shows the full entry", () => {
  const root = fresh();
  try {
    assert.equal(contactShowBlocker(root, "Johnny Davis"), null);
    assert.equal(contactShowBlocker(root, "johnny-davis"), null);
    assert.equal(contactShowBlocker(root, "JOHNNY DAVIS"), null);
    const shown = findContactForShow(root, "Johnny Davis");
    assert.equal(shown.name, "johnny-davis");
    assert.equal(shown.note, "Texts are fine");
    assert.equal(shown.email, "johnny@example.test");
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact show gate: a separator-folded name is refused with the correction, reads nothing back, and leaks no contact content", () => {
  const root = fresh();
  try {
    const blocker = contactShowBlocker(root, "JohnnyDavis")!;
    assert.equal(
      blocker,
      "Contact not found: \"JohnnyDavis\". Contacts: johnny-davis, cy-b. Did you mean \"johnny-davis\"?",
    );
    assert.doesNotMatch(blocker, /Texts are fine|Reviewer|johnny@example/);
    assert.throws(() => findContactForShow(root, "JohnnyDavis"), (e: unknown) => e instanceof Error && e.message === blocker);
    assert.deepEqual(listContacts(root).map(c => c.name), ["johnny-davis", "cy-b"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact show gate: a missing-separator name corrects the same way", () => {
  const root = fresh();
  try {
    const blocker = contactShowBlocker(root, "CYB")!;
    assert.match(blocker, /Did you mean "cy-b"\?$/);
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact show gate: an unknown name names the registry with no correction", () => {
  const root = fresh();
  try {
    const blocker = contactShowBlocker(root, "ghost")!;
    assert.equal(blocker, "Contact not found: \"ghost\". Contacts: johnny-davis, cy-b");
    assert.throws(() => findContactForShow(root, "ghost"));
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact show gate: an empty registry names none registered", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-contact-show-gate-"));
  try {
    assert.equal(contactShowBlocker(root, "ghost"), "Contact not found: \"ghost\". Contacts: none registered");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact show gate: an ambiguous fold offers no correction", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-contact-show-gate-"));
  try {
    upsertContact(root, { name: "A Bc", note: "one" });
    upsertContact(root, { name: "Ab C", note: "two" });
    const blocker = contactShowBlocker(root, "A B C")!;
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.equal(listContacts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("contact show gate: the store seam keeps its null contract", () => {
  const root = fresh();
  try {
    assert.equal(getContact(root, "nope"), null);
    assert.equal(getContact(root, "JohnnyDavis"), null);
    assert.equal(getContact(root, "Johnny Davis")?.name, "johnny-davis");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
