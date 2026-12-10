import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

// Per-contact permission notes (P12). SAM works for other people through its
// owner, and every person it might write to gets a standing note: what is
// fine, what needs care, and the hard case - noDraft, "never draft anything
// to this person" - which the drafting path refuses outright. A contact with
// no record carries no restriction; a note is how the owner teaches SAM the
// boundaries person by person. Notes are owner words (CLI / owner surfaces),
// never something a chat or a visitor can set.
//
// The Address Book (Dip, 2026-11-16): the same store is also SAM's people
// file, modeled on Mita's people files. A record may carry who the person
// is to the owner (relationship, only ever in the owner's own words -
// never guessed), contact details the owner actually gave, fact lines
// learned in conversation (notes), a special flag for the inner circle,
// and mention bookkeeping (first / last mentioned, the source chats each
// fact came from). The store stays the source of truth; every mutation
// re-renders the human-readable face - .sam/address-book/<slug>.md per
// person plus an INDEX.md ordered by closeness, special people first -
// in the same act, so the files can never drift from the store. Unknown
// fields stay absent: a card never invents a relationship or a detail.
export interface Contact {
  name: string; display: string; note: string; noDraft: boolean;
  createdAt: string; updatedAt: string;
  relationship?: string;
  email?: string;
  phone?: string;
  handles?: string[];
  notes?: string[];
  special?: boolean;
  firstMentionedAt?: string;
  lastMentionedAt?: string;
  sourceChats?: string[];
}
function contactsPath(root: string): string { return join(resolve(root), ".sam", "contacts.json"); }
function contactsDbFile(root: string): string { return join(resolve(root), ".sam", "contacts.db"); }
// State convergence (UNIFICATION item 4, sixteenth store): the contacts
// registry is SQLite (.sam/contacts.db, the minis pattern), one row per
// contact keyed by its slug name holding the contact's full JSON, rowid
// order = the old file order. The old contacts.json was rewritten whole
// on every upsert and every remove, and its writers (the CLI) ran beside
// draftBlockedFor readers on every draft creation and listContacts
// readers in the dashboard status build, so two writers holding the
// same snapshot silently lost the second one's change - permission-
// shaped here: a noDraft mark (the one hard rule a note can carry) could
// vanish or revert under a concurrent save and let a draft be created
// to exactly the person the owner marked never. Here each mutation is
// a single-row INSERT, UPDATE, or DELETE, and connections carry a
// busy_timeout so a writer waits out a peer's transaction instead of
// dying on "database is locked". First open imports a legacy
// contacts.json in file order and renames it contacts.json.migrated -
// imported, never deleted; a malformed file or a non-array payload
// imports nothing and is left in place (the migrated shape reads it as
// no contacts, exactly the old forgiving contract). A pure read on an
// install with neither file creates nothing. The P9 backup snapshots
// every .sam/*.db generically, so the migrated store is carried with
// no backup change.
function openContactsStore(root: string): Database.Database {
  const dir = join(resolve(root), ".sam");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("Unsafe SAM state directory");
  const db = openDatabase(contactsDbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS contacts (name TEXT PRIMARY KEY, data TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS contact_offers (name TEXT PRIMARY KEY, state TEXT NOT NULL, at TEXT NOT NULL)");
  migrateLegacyContacts(db, root);
  return db;
}
function migrateLegacyContacts(db: Database.Database, root: string): void {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM contacts").get() as { n: number };
  if (n > 0) return;
  const file = contactsPath(root);
  if (!existsSync(file)) return;
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (!Array.isArray(data)) return;
  const insert = db.prepare("INSERT OR IGNORE INTO contacts (name, data) VALUES (?, ?)");
  const importAll = db.transaction((rows: unknown[]) => {
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const contact = raw as Partial<Contact>;
      if (typeof contact.name !== "string" || !contact.name) continue;
      insert.run(contact.name, JSON.stringify(contact));
    }
  });
  importAll(data);
  renameSync(file, file + ".migrated");
}
function rowToContact(data: string): Contact | null {
  try { const value: unknown = JSON.parse(data); return value && typeof value === "object" ? value as Contact : null; }
  catch { return null; }
}
function storeExists(root: string): boolean {
  return existsSync(contactsDbFile(root)) || existsSync(contactsPath(root));
}
// Failure visibility (gap found 2026-11-14, hourly run
// 15:04 EST): the contact store holds the per-person
// permission notes, including the one hard rule a note can
// carry (noDraft), and every touch opened it raw.
// listContacts rides the dashboard status build and the CLI
// contacts views; getContact / draftBlockedFor ride every
// draft creation; upsertContact / updateContact /
// removeContact are the CLI's owner writes. A dead
// contacts.db threw into whichever catch happened to wrap
// the call with the seam unnamed, and no contact-failed
// kind existed, so the class was uncountable - and any
// reader folding a dead store as "no contacts" would
// silently drop a noDraft mark and let a draft be created
// to exactly the person the owner marked never. Now the
// store's touches own their failure (the pairing /
// channels precedent): a failed touch ledgers ONE
// contact-failed line (phase read for listContacts /
// getContact and draftBlockedFor riding it, write for
// upsertContact / updateContact / removeContact; actor
// sam; the verbatim reason collapsed and capped; never any
// contact record - a note is the owner's words about a
// person, not failure data), tags the error, and rethrows
// exactly, so every caller's handling is unchanged and the
// permission check still fails closed (a draft whose block
// check could not run is not created). Validation errors
// (bad name / note) are not store failures and ledger
// nothing. An absent store still reads as no contacts with
// no line and creates nothing, and torn row payloads still
// parse forgiving - only the store touch is guarded.
export type ContactPhase = "read" | "write";

export function contactFailureSummary(phase: ContactPhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Contact " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a contact-failed line carries (census sprint
 * 2026-11-17): recordContactFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function contactFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordContactFailure(root: string, phase: ContactPhase, error: unknown): void {
  const reason = contactFailureReason(error);
  recordActivity(root, "sam", "contact-failed", contactFailureSummary(phase, reason));
}

// The contact failed history scorecard (2026-11-23, the
// measured-proof series): the contact store's touches ledger
// every failure as a "contact-failed" line through the ONE
// writer above (contactFailureSummary, fixed shape "Contact
// <phase> failed: <reason>", capped 200; phases read / write,
// ridden by recordContactFailure from the store seams, actor
// sam) - and while self-work's classifyDefect labels single
// lines and the Address Book render failures carry their own
// fold (address-book-failed), no surface folds this kind, so
// a dead contacts store - the store holding the per-person
// permission notes, including the noDraft hard rule the
// drafting path checks on every draft - could fail every
// touch with nothing counting the class in aggregate, and a
// reader folding a dead store as "no contacts" would be
// exactly the silent failure the seam was built to prevent.
// Every failure line is by construction a store touch that
// did not complete, so the verdict is attention when any
// failure was ever recorded or any line is unparseable,
// else clear. This parser is strict: only the two phases
// the writer writes parse, and a non-empty reason is
// required and consumed, never printed - a reason can carry
// a store path and never surfaces here, and no contact
// record (a note is the owner's words about a person) ever
// enters the fold. A line from any other kind never parses.
// A pure read: it creates nothing, updates nothing, and
// reads no contact record - the store seams themselves are
// untouched.
export function parseContactFailedSummary(summary: string): { phase: ContactPhase } | null {
  const m = /^Contact (read|write) failed: ([\s\S]+)$/.exec(summary);
  if (!m) return null;
  if (!(m[2] ?? "").trim()) return null;
  return { phase: m[1] as ContactPhase };
}

export function contactFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact-failed" });
  let failed = 0;
  let unparseable = 0;
  let read = 0;
  let write = 0;
  for (const line of lines) {
    const parsed = parseContactFailedSummary(line.summary);
    if (parsed) {
      failed += 1;
      if (parsed.phase === "read") read += 1;
      else write += 1;
      continue;
    }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Contact failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(read) + " read");
  parts.push(String(write) + " write");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

function tagContactLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { contactLedgered?: boolean }).contactLedgered = true;
  }
}

export function isContactLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { contactLedgered?: boolean }).contactLedgered === true;
}

function failContact(root: string, phase: ContactPhase, error: unknown): never {
  if (!isContactLedgered(error) && !isContactShapeError(error)) recordContactFailure(root, phase, error);
  tagContactLedgered(error);
  throw error;
}
// The noDraft grade (gap found 2026-12-07, hourly run
// 16:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so noDraft rode the fold
// ungraded while noDraft IS the one hard permission a
// contact record carries - draftBlockedFor returns the
// contact when contact.noDraft is truthy and the
// drafting path refuses outright on it; the dashboard
// contacts render and own-tools read the same field by
// truthiness. Proven against the built dist on scratch
// beside one clean control: a contact stored with
// noDraft "false" (the string) read back raw through
// listContacts and draftBlockedFor BLOCKED the person -
// the stored intent inverted, because every consumer
// reads the flag by truthiness; 42, {}, and [] blocked
// the same way; 0, null, and an absent noDraft read
// back raw unnamed and read as draftable only by
// accident of falsiness. The writers grade the shape
// by construction (upsertContact stores !!input.noDraft
// on both the create and patch paths) - the read fold
// was the one place it rode bare. The readers
// (listContacts and findContactRow - rowToContact's
// only consumers) now grade every returned record
// through assertContactNoDraft (a real boolean passes -
// true and false are both standing reads, false being
// the draftable read; anything else dies on "Contact
// noDraft is not a boolean", shape only, never a
// value), with the grade running after both doors'
// store-touch try closes so a shape failure ledgers no
// contact-failed line of its own (failContact skips
// the ledger for a shape-tagged error, the connector
// precedent). getContact, draftBlockedFor,
// updateContact, and upsertContact ride the graded
// reads, so a write against a misshapen record fails
// at its read instead of preserving the misshape.
// rowToContact keeps its torn-JSON contract (an
// unparseable row still reads as no contact; only a
// parsed record is graded).
export function assertContactNoDraft(contact: Contact): void {
  const noDraft = (contact as { noDraft?: unknown }).noDraft;
  if (typeof noDraft !== "boolean") {
    const error = new Error("Contact noDraft is not a boolean") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The name grade (gap found 2026-12-07, hourly run
// 17:04 EST, proven in that run's research; built
// 2026-12-07, hourly run 18:04 EST): rowToContact cast
// each stored row's JSON straight to Contact, so name
// rode the fold ungraded beside the noDraft grade,
// while name IS the contact record's identity token -
// the row key is the slug, contactRegistryBlocker and
// the scorecard name records by it, and
// writeAddressBook builds each person's file path from
// it (personFilePath joins the Address Book dir with
// contact.name + ".md"). Proven against the built dist
// on scratch beside one clean control: a contact stored
// with name 42, "", " sam", null, true, {}, [], or
// absent read back raw through listContacts and
// getContact, unnamed; and a contact stored with name
// "../escape" read back raw and writeAddressBook wrote
// escape.md OUTSIDE the address-book directory (into
// .sam/ itself) - a misshapen name is not only a broken
// lookup, it is a path escape at the render every
// mutation rides. The writers grade the shape by
// construction (upsertContact stores
// name = contactSlug(display); the legacy migration
// imports any non-empty string name) - the read fold
// was the one place it rode bare. The readers
// (listContacts and findContactRow - rowToContact's
// only consumers) now grade every returned record
// through assertContactName beside assertContactNoDraft
// (a non-empty string that is its own trim and carries
// no path separator and is not a dot segment passes -
// the mini id grade's union of the writers' shapes,
// plus the one refusal the render path itself demands:
// a name with "/" or "\" in it, or "." / "..", is a
// path, not a name, and the Address Book join would
// carry it out of the directory; anything else dies on
// "Contact name is not a valid contact name", shape
// only, never a value), with the grade
// running after both doors' store-touch try closes so a
// shape failure ledgers no contact-failed line of its
// own (failContact skips the ledger for a shape-tagged
// error, the noDraft precedent). getContact,
// draftBlockedFor, updateContact, and upsertContact ride
// the graded reads, so a write against a misshapen
// record fails at its read instead of preserving the
// misshape - and the Address Book render can no longer
// be handed a name that walks out of its directory.
// rowToContact keeps its torn-JSON contract (an
// unparseable row still reads as no contact; only a
// parsed record is graded).
export function assertContactName(contact: Contact): void {
  const name = (contact as { name?: unknown }).name;
  if (typeof name !== "string" || name !== name.trim() || name.length < 1
    || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    const error = new Error("Contact name is not a valid contact name") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The display grade (gap found 2026-12-07, hourly run
// 19:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so display rode the fold
// ungraded beside the noDraft and name grades, while
// display IS the person's human-facing heading -
// renderPersonFile heads the Address Book page with
// it, renderAddressBookIndex prints it bold, and
// addressBookOrder sorts on it. Proven against the
// built dist on scratch beside one clean control: a
// contact stored with display 42, "", " sam", null,
// true, {}, [], or absent read back raw through
// listContacts and getContact, unnamed; a stored 42
// rendered the page head "# 42" (an object renders
// "# [object Object]"); and a 500-char display read
// back raw past the writers' 120 cap. The writers
// grade the shape by construction (upsertContact
// stores display = the trimmed input name, refusing a
// display over 120 chars and any name with no slug) -
// the read fold was the one place it rode bare. The
// readers (listContacts and findContactRow -
// rowToContact's only consumers) now grade every
// returned record through assertContactDisplay beside
// assertContactNoDraft and assertContactName (a string
// that is its own trim, 1 to 120 chars, passes - the
// writers' shape; anything else dies on "Contact
// display is not a valid contact display", shape only,
// never a value), with the grade running after both
// doors' store-touch try closes so a shape failure
// ledgers no contact-failed line of its own (failContact
// skips the ledger for a shape-tagged error, the
// noDraft precedent). getContact, draftBlockedFor,
// updateContact, and upsertContact ride the graded
// reads, so a write against a misshapen record fails
// at its read instead of preserving the misshape.
// rowToContact keeps its torn-JSON contract (an
// unparseable row still reads as no contact; only a
// parsed record is graded).
export function assertContactDisplay(contact: Contact): void {
  const display = (contact as { display?: unknown }).display;
  if (typeof display !== "string" || display !== display.trim() || display.length < 1 || display.length > 120) {
    const error = new Error("Contact display is not a valid contact display") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The note grade (gap found 2026-12-07, hourly run
// 20:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so note rode the fold ungraded
// beside the noDraft, name, and display grades, while
// note IS the owner's standing permission words for the
// person - renderPersonFile prints it verbatim under
// "## Permission note" on the person's Address Book
// page, and the drafting surfaces read it as the
// context around the noDraft rule. Proven against the
// built dist on scratch beside one clean control: a
// contact stored with note 42, null, true, {}, [], an
// untrimmed string, a 2001-char string, or absent read
// back raw through listContacts and getContact,
// unnamed; a stored 42 rendered the page's permission
// section as "42" (an object renders "[object
// Object]"); and a 2001-char note read back raw past
// the writers' 2000 cap. The writers grade the shape
// by construction (upsertContact stores
// note = (input.note ?? "").trim(), refusing a note
// over 2000 chars) - the read fold was the one place
// it rode bare. The readers (listContacts and
// findContactRow - rowToContact's only consumers) now
// grade every returned record through
// assertContactNote beside assertContactNoDraft,
// assertContactName, and assertContactDisplay (a
// string that is its own trim, at most 2000 chars,
// passes - the writers' shape, the empty string being
// the standing no-note read; anything else dies on
// "Contact note is not a valid contact note", shape
// only, never a value - a note is the owner's words
// about a person and never enters an error), with the
// grade running after both doors' store-touch try
// closes so a shape failure ledgers no contact-failed
// line of its own (failContact skips the ledger for a
// shape-tagged error, the noDraft precedent).
// getContact, draftBlockedFor, updateContact, and
// upsertContact ride the graded reads, so a write
// against a misshapen record fails at its read instead
// of preserving the misshape. rowToContact keeps its
// torn-JSON contract (an unparseable row still reads
// as no contact; only a parsed record is graded).
export function assertContactNote(contact: Contact): void {
  const note = (contact as { note?: unknown }).note;
  if (typeof note !== "string" || note !== note.trim() || note.length > 2000) {
    const error = new Error("Contact note is not a valid contact note") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The createdAt grade (gap found 2026-12-07, hourly run
// 21:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so createdAt rode the fold
// ungraded beside the noDraft, name, display, and note
// grades, while createdAt IS the contact record's
// creation stamp - consumers parse and fall back on it
// (the Address Book ordering stamp chain and the
// first-mention fallback), and upsertContact backfills
// firstMentionedAt FROM a misshapen createdAt,
// propagating the misshape into a second field. Proven
// against the built dist on scratch beside one clean
// control: a contact stored with createdAt 42, "",
// "not-a-date", null, true, {}, [], or absent read back
// raw through listContacts, unnamed (a stored 42 parses
// through Date.parse to the year 2042, every other
// misshape to NaN - the mini created_at lesson). The
// writers grade the shape by construction
// (upsertContact stamps new Date().toISOString() on
// create; the patch path preserves the stored stamp) -
// the read fold was the one place it rode bare. The
// readers (listContacts and findContactRow -
// rowToContact's only consumers) now grade every
// returned record through assertContactCreatedAt
// beside the standing grades (a string Date.parse
// reads to a finite time passes - the mini created_at
// grade's shape: shape plus parseability, never a
// value ruling; anything else dies on "Contact
// createdAt is not a valid timestamp", shape only,
// never a value), with the grade running after both
// doors' store-touch try closes so a shape failure
// ledgers no contact-failed line of its own (failContact
// skips the ledger for a shape-tagged error, the
// noDraft precedent). getContact, draftBlockedFor,
// updateContact, and upsertContact ride the graded
// reads, so a write against a misshapen record fails
// at its read instead of preserving (or propagating)
// the misshape. rowToContact keeps its torn-JSON
// contract (an unparseable row still reads as no
// contact; only a parsed record is graded).
export function assertContactCreatedAt(contact: Contact): void {
  const createdAt = (contact as { createdAt?: unknown }).createdAt;
  if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) {
    const error = new Error("Contact createdAt is not a valid timestamp") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The updatedAt grade (gap found 2026-12-07, hourly run
// 22:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so updatedAt rode the fold
// ungraded beside the noDraft, name, display, note, and
// createdAt grades, while updatedAt IS the contact
// record's recency stamp - addressBookOrder's stamp
// chain sorts every people surface on it as a string,
// renderPersonFile prints its day slice as the person's
// Last mentioned line, and the dashboard contacts sort
// compares it as a string. Proven against the built
// dist on scratch beside one clean control: a contact
// stored with updatedAt 42, "", "not-a-date", null,
// true, {}, [], or absent read back raw through
// listContacts, unnamed (a stored 42 parses through
// Date.parse to the year 2042, so a misshapen record
// would sort as the most recently touched person on
// every surface). The writers grade the shape by
// construction (upsertContact stamps
// new Date().toISOString() on create and on patch) -
// the read fold was the one place it rode bare. The
// readers (listContacts and findContactRow -
// rowToContact's only consumers) now grade every
// returned record through assertContactUpdatedAt
// beside the standing grades (a string Date.parse
// reads to a finite time passes - the createdAt
// grade's shape: shape plus parseability, never a
// value ruling; anything else dies on "Contact
// updatedAt is not a valid timestamp", shape only,
// never a value), with the grade running after both
// doors' store-touch try closes so a shape failure
// ledgers no contact-failed line of its own (failContact
// skips the ledger for a shape-tagged error, the
// noDraft precedent). getContact, draftBlockedFor,
// updateContact, and upsertContact ride the graded
// reads, so a write against a misshapen record fails
// at its read instead of preserving the misshape.
// rowToContact keeps its torn-JSON contract (an
// unparseable row still reads as no contact; only a
// parsed record is graded).
export function assertContactUpdatedAt(contact: Contact): void {
  const updatedAt = (contact as { updatedAt?: unknown }).updatedAt;
  if (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) {
    const error = new Error("Contact updatedAt is not a valid timestamp") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The relationship grade (gap found 2026-12-07, hourly
// run 23:04 EST): rowToContact cast each stored row's
// JSON straight to Contact, so relationship rode the
// fold ungraded beside the noDraft, name, display,
// note, createdAt, and updatedAt grades, while
// relationship IS who the person is to the owner, in
// the owner's own words only - renderPersonFile prints
// it verbatim as the person's "- Relationship:" line,
// renderAddressBookIndex joins it into the index detail
// line, and the dashboard contacts render appends it
// to the person's name. Proven against the built dist
// on scratch beside one clean control: a contact
// stored with relationship 42, "", " sam ", null, true,
// {}, [], or a 201-char string read back raw through
// listContacts, unnamed; a stored 42 rendered the page
// line as "- Relationship: 42" (an object renders
// "[object Object]"); and a 201-char value read back
// raw past the writers' 200 cap. Absent read back as
// absent, which is the standing legitimate read for an
// optional field: a card never invents a relationship,
// so absence is not a misshape. The writers grade the
// shape by construction (upsertContact stores
// relationship = cleanField(input.relationship, 200):
// trimmed, empty becomes absent, over 200 refused) -
// the read fold was the one place it rode bare. The
// readers (listContacts and findContactRow -
// rowToContact's only consumers) now grade every
// returned record through assertContactRelationship
// beside the standing grades (absent passes; a present
// value passes only as a string that is its own trim,
// 1 to 200 chars - the writers' shape; anything else
// dies on "Contact relationship is not a valid contact
// relationship", shape only, never a value - a
// relationship is the owner's words about a person and
// never enters an error), with the grade running after
// both doors' store-touch try closes so a shape failure
// ledgers no contact-failed line of its own (failContact
// skips the ledger for a shape-tagged error, the
// noDraft precedent). getContact, draftBlockedFor,
// updateContact, and upsertContact ride the graded
// reads, so a write against a misshapen record fails
// at its read instead of preserving the misshape.
// rowToContact keeps its torn-JSON contract (an
// unparseable row still reads as no contact; only a
// parsed record is graded).
export function assertContactRelationship(contact: Contact): void {
  const relationship = (contact as { relationship?: unknown }).relationship;
  if (relationship === undefined) return;
  if (typeof relationship !== "string" || relationship !== relationship.trim() || relationship.length < 1 || relationship.length > 200) {
    const error = new Error("Contact relationship is not a valid contact relationship") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The email grade (gap found 2026-12-08, hourly run
// 00:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so email rode the fold ungraded
// beside the noDraft, name, display, note, createdAt,
// updatedAt, and relationship grades, while email IS
// the person's address as the owner recorded it -
// renderPersonFile prints it verbatim as the person's
// "- Email:" line, renderAddressBookIndex prefers it
// over phone in the index detail line, and the contacts
// tool surface hands it to the model as the person's
// email. Proven against the built dist on scratch
// beside one clean control: a contact stored with
// email 42, "", " sam@example.com ", null, true, {},
// [], or a 201-char string read back raw through
// listContacts, unnamed; a stored 42 rendered the page
// line as "- Email: 42" (an object renders "[object
// Object]"); and a 201-char value read back raw past
// the writers' 200 cap. Absent read back as absent,
// which is the standing legitimate read for an optional
// field: a card never invents an address, so absence
// is not a misshape. The writers grade the shape by
// construction (upsertContact stores email =
// cleanField(input.email, 200): trimmed, empty becomes
// absent, over 200 refused) - the read fold was the
// one place it rode bare. The readers (listContacts
// and findContactRow - rowToContact's only consumers)
// now grade every returned record through
// assertContactEmail beside the standing grades
// (absent passes; a present value passes only as a
// string that is its own trim, 1 to 200 chars - the
// writers' shape; anything else dies on "Contact email
// is not a valid contact email", shape only, never a
// value - an email is a person's address and never
// enters an error), with the grade running after both
// doors' store-touch try closes so a shape failure
// ledgers no contact-failed line of its own (failContact
// skips the ledger for a shape-tagged error, the
// noDraft precedent). getContact, draftBlockedFor,
// updateContact, and upsertContact ride the graded
// reads, so a write against a misshapen record fails
// at its read instead of preserving the misshape.
// rowToContact keeps its torn-JSON contract (an
// unparseable row still reads as no contact; only a
// parsed record is graded).
export function assertContactEmail(contact: Contact): void {
  const email = (contact as { email?: unknown }).email;
  if (email === undefined) return;
  if (typeof email !== "string" || email !== email.trim() || email.length < 1 || email.length > 200) {
    const error = new Error("Contact email is not a valid contact email") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The phone grade (gap found 2026-12-08, hourly run
// 01:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so phone rode the fold ungraded
// beside the noDraft, name, display, note, createdAt,
// updatedAt, relationship, and email grades, while
// phone IS the person's number as the owner recorded
// it - renderPersonFile prints it verbatim as the
// person's "- Phone:" line, renderAddressBookIndex
// falls back to it in the index detail line when no
// email is present, and the contacts tool surface
// hands it to the model as the person's phone. Proven
// against the built dist on scratch beside one clean
// control: a contact stored with phone 42, "",
// " 555-0100 ", null, true, {}, [], or a 61-char string
// read back raw through listContacts, unnamed; a
// stored 42 rendered the page line as "- Phone: 42"
// (an object renders "[object Object]"); and a 61-char
// value read back raw past the writers' 60 cap. Absent
// read back as absent, which is the standing
// legitimate read for an optional field: a card never
// invents a number, so absence is not a misshape. The
// writers grade the shape by construction
// (upsertContact stores phone = cleanField(input.phone,
// 60): trimmed, empty becomes absent, over 60 refused)
// - the read fold was the one place it rode bare. The
// readers (listContacts and findContactRow -
// rowToContact's only consumers) now grade every
// returned record through assertContactPhone beside
// the standing grades (absent passes; a present value
// passes only as a string that is its own trim, 1 to
// 60 chars - the writers' shape; anything else dies on
// "Contact phone is not a valid contact phone", shape
// only, never a value - a phone is a person's number
// and never enters an error), with the grade running
// after both doors' store-touch try closes so a shape
// failure ledgers no contact-failed line of its own
// (failContact skips the ledger for a shape-tagged
// error, the noDraft precedent). getContact,
// draftBlockedFor, updateContact, and upsertContact
// ride the graded reads, so a write against a
// misshapen record fails at its read instead of
// preserving the misshape. rowToContact keeps its
// torn-JSON contract (an unparseable row still reads
// as no contact; only a parsed record is graded).
export function assertContactPhone(contact: Contact): void {
  const phone = (contact as { phone?: unknown }).phone;
  if (phone === undefined) return;
  if (typeof phone !== "string" || phone !== phone.trim() || phone.length < 1 || phone.length > 60) {
    const error = new Error("Contact phone is not a valid contact phone") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The handles grade (gap found 2026-12-08, hourly run
// 02:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so handles rode the fold
// ungraded beside the noDraft, name, display, note,
// createdAt, updatedAt, relationship, email, and phone
// grades, while handles ARE the person's public
// identities as the owner recorded them -
// renderPersonFile prints them joined verbatim as the
// person's "- Handles:" line, and the contacts tool
// surface hands them to the model as the person's
// handles. Proven against the built dist on scratch
// beside one clean control: a contact stored with
// handles 42, "@shape", "", null, true, {}, [],
// ["@ok", 42], [" @untrimmed"], [""], a 121-char entry,
// or 11 entries read back raw through listContacts,
// unnamed; a mixed array rendered the page line as
// "- Handles: @ok, 42", and a bare string handles
// crashed writeAddressBook outright with a raw
// "contact.handles.join is not a function" TypeError.
// Absent read back as absent, which is the standing
// legitimate read for an optional field: a card never
// invents a handle, so absence is not a misshape. The
// writers grade the shape by construction
// (upsertContact stores handles = the input list
// mapped to trimmed non-empty strings, refusing more
// than 10 entries or any entry over 120 chars, an
// empty result becoming absent) - the read fold was
// the one place it rode bare. The readers (listContacts
// and findContactRow - rowToContact's only consumers)
// now grade every returned record through
// assertContactHandles beside the standing grades
// (absent passes; a present value passes only as an
// array of 1 to 10 strings, each its own trim, 1 to
// 120 chars - the writers' shape; anything else dies
// on "Contact handles is not a valid contact handles",
// shape only, never a value - handles are a person's
// public identities and never enter an error), with
// the grade running after both doors' store-touch try
// closes so a shape failure ledgers no contact-failed
// line of its own (failContact skips the ledger for a
// shape-tagged error, the noDraft precedent).
// getContact, draftBlockedFor, updateContact, and
// upsertContact ride the graded reads, so a write
// against a misshapen record fails at its read instead
// of preserving the misshape. rowToContact keeps its
// torn-JSON contract (an unparseable row still reads
// as no contact; only a parsed record is graded).
export function assertContactHandles(contact: Contact): void {
  const handles = (contact as { handles?: unknown }).handles;
  if (handles === undefined) return;
  if (!Array.isArray(handles) || handles.length < 1 || handles.length > 10 || handles.some(h => typeof h !== "string" || h !== h.trim() || h.length < 1 || h.length > 120)) {
    const error = new Error("Contact handles is not a valid contact handles") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The notes grade (gap found 2026-12-08, hourly run
// 03:04 EST): rowToContact cast each stored row's JSON
// straight to Contact, so notes rode the fold ungraded
// beside the noDraft, name, display, note, createdAt,
// updatedAt, relationship, email, phone, and handles
// grades, while notes ARE the facts SAM learned about
// the person - renderPersonFile prints each one
// verbatim as a "- " fact line under the person's
// Notes heading, and the contacts tool surface hands
// them to the model as the person's notes. Proven
// against the built dist on scratch beside one clean
// control: a contact stored with notes 42, "bare
// fact", "", null, true, {}, [], ["ok fact", 42],
// [" untrimmed"], [""], a 1001-char entry, or 101
// entries read back raw through listContacts, unnamed;
// a bare string rendered the person's page as one fact
// line per character, and a mixed array rendered
// "- 42" as a learned fact. Absent read back as
// absent, which is the standing legitimate read for an
// optional field: a card never invents a fact, so
// absence is not a misshape. The writers grade the
// shape by construction (upsertContact maps input
// notes to trimmed non-empty strings, refusing any
// entry over 1000 chars, an empty result becoming
// absent, and the append door keeps only the last 100
// with slice(-100)) - the read fold was the one place
// it rode bare. The readers (listContacts and
// findContactRow - rowToContact's only consumers) now
// grade every returned record through
// assertContactNotes beside the standing grades
// (absent passes; a present value passes only as an
// array of 1 to 100 strings, each its own trim, 1 to
// 1000 chars - the writers' shape; anything else dies
// on "Contact notes is not a valid contact notes",
// shape only, never a value - notes are the person's
// facts and never enter an error), with the grade
// running after both doors' store-touch try closes so
// a shape failure ledgers no contact-failed line of
// its own (failContact skips the ledger for a
// shape-tagged error, the noDraft precedent).
// getContact, draftBlockedFor, updateContact, and
// upsertContact ride the graded reads, so a write
// against a misshapen record fails at its read instead
// of preserving the misshape. rowToContact keeps its
// torn-JSON contract (an unparseable row still reads
// as no contact; only a parsed record is graded).
export function assertContactNotes(contact: Contact): void {
  const notes = (contact as { notes?: unknown }).notes;
  if (notes === undefined) return;
  if (!Array.isArray(notes) || notes.length < 1 || notes.length > 100 || notes.some(n => typeof n !== "string" || n !== n.trim() || n.length < 1 || n.length > 1000)) {
    const error = new Error("Contact notes is not a valid contact notes") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// Contact special grading (gap found 2026-12-08,
// hourly run 04:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so special rode the
// fold ungraded beside the noDraft, name, display,
// note, createdAt, updatedAt, relationship, email,
// phone, handles, and notes grades, while special IS
// the owner's inner-circle mark - every consumer reads
// it by truthiness: renderPersonFile prints the " ★"
// heading mark and the "★ Special: inner circle" line,
// renderAddressBookIndex prefixes "★ " and
// addressBookOrder sorts special people first, the
// contacts tool surface hands the model special:true,
// and the dashboard contacts render prefixes "★ ".
// Proven against the built dist on scratch beside one
// clean control: a contact stored with special 42,
// "false", "true", "", null, {}, [], 0, or 1 read back
// raw through listContacts, unnamed; the string "false"
// rendered the person MARKED SPECIAL - the stored
// intent inverted, the noDraft "false" class on an
// optional field - and 42, {}, [], and 1 marked the
// person the same way, while "", null, and 0 read as
// not special only by accident of falsiness. Absent
// read back as absent, which is the standing
// legitimate read for an optional field: a card never
// invents an inner-circle mark, so absence is not a
// misshape. The writers grade the shape by
// construction (upsertContact stores !!input.special
// on both the create and patch paths, only when the
// input names the field) - the read fold was the one
// place it rode bare. The readers (listContacts and
// findContactRow - rowToContact's only consumers) now
// grade every returned record through
// assertContactSpecial beside the standing grades
// (absent passes; a present value passes only as a
// boolean, true and false both standing reads - the
// writers' shape; anything else dies on "Contact
// special is not a valid contact special", shape only,
// never a value), with the grade running after both
// doors' store-touch try closes so a shape failure
// ledgers no contact-failed line of its own
// (failContact skips the ledger for a shape-tagged
// error, the noDraft precedent). getContact,
// draftBlockedFor, updateContact, and upsertContact
// ride the graded reads, so a write against a
// misshapen record fails at its read instead of
// preserving the misshape. rowToContact keeps its
// torn-JSON contract (an unparseable row still reads
// as no contact; only a parsed record is graded).
export function assertContactSpecial(contact: Contact): void {
  const special = (contact as { special?: unknown }).special;
  if (special === undefined) return;
  if (typeof special !== "boolean") {
    const error = new Error("Contact special is not a valid contact special") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The firstMentionedAt grade (gap found 2026-12-08,
// hourly run 05:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so firstMentionedAt
// rode the fold ungraded beside the noDraft, name,
// display, note, createdAt, updatedAt, relationship,
// email, phone, handles, notes, and special grades,
// while firstMentionedAt IS the person's first day in
// SAM's memory - renderPersonFile prints its day slice
// as the "- First mentioned:" line (falling back to
// createdAt only on null/undefined), the contacts tool
// surface slices it for the model, and upsertContact's
// patch path backfills it from createdAt only when it
// is falsy, so a stored misshape is preserved forever
// instead of healed. Proven against the built dist on
// scratch beside one clean control: a contact stored
// with firstMentionedAt 42, "", "not-a-date", null,
// true, {}, [], or 0 read back raw through
// listContacts, unnamed; 42, true, and {} crashed
// renderPersonFile outright ("iso.slice is not a
// function"), "not-a-date" printed verbatim as the
// first-mentioned day, [] printed an empty day, null
// silently fell back to createdAt, and "" and 0
// suppressed the line only by accident of falsiness.
// Absent read back as absent, which is the standing
// legitimate read for an optional field: a card never
// invents a first mention, so absence is not a
// misshape (the patch path backfills it on the next
// write). The writers grade the shape by construction
// (upsertContact stamps new Date().toISOString() on
// create and backfills the stored createdAt, itself
// now graded, on patch) - the read fold was the one
// place it rode bare. The readers (listContacts and
// findContactRow - rowToContact's only consumers) now
// grade every returned record through
// assertContactFirstMentionedAt beside the standing
// grades (absent passes; a present value passes only
// as a string Date.parse reads to a finite time - the
// createdAt grade's shape: shape plus parseability,
// never a value ruling; anything else dies on
// "Contact firstMentionedAt is not a valid timestamp",
// shape only, never a value), with the grade running
// after both doors' store-touch try closes so a shape
// failure ledgers no contact-failed line of its own
// (failContact skips the ledger for a shape-tagged
// error, the noDraft precedent). getContact,
// draftBlockedFor, updateContact, and upsertContact
// ride the graded reads, so a write against a
// misshapen record fails at its read instead of
// preserving the misshape. rowToContact keeps its
// torn-JSON contract (an unparseable row still reads
// as no contact; only a parsed record is graded).
export function assertContactFirstMentionedAt(contact: Contact): void {
  const firstMentionedAt = (contact as { firstMentionedAt?: unknown }).firstMentionedAt;
  if (firstMentionedAt === undefined) return;
  if (typeof firstMentionedAt !== "string" || !Number.isFinite(Date.parse(firstMentionedAt))) {
    const error = new Error("Contact firstMentionedAt is not a valid timestamp") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The lastMentionedAt grade (gap found 2026-12-08,
// hourly run 06:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so lastMentionedAt
// rode the fold ungraded beside the noDraft, name,
// display, note, createdAt, updatedAt, relationship,
// email, phone, handles, notes, special, and
// firstMentionedAt grades, while lastMentionedAt IS
// the person's most recent day in SAM's memory -
// renderPersonFile prints its day slice as the
// "- Last mentioned:" line (falling back to updatedAt
// only on null/undefined), addressBookOrder sorts
// people by it, the contacts tool surface slices it
// for the model, and the dashboard sorts the Address
// Book by it, so a stored misshape was preserved
// forever instead of healed (upsertContact's patch
// path restamps it from now on every write, but a
// record nobody writes again keeps the misshape).
// Proven against the built dist on scratch beside one
// clean control: a contact stored with lastMentionedAt
// 42, "", "not-a-date", null, true, {}, [], or 0 read
// back raw through listContacts, unnamed; 42, true, and
// {} crashed renderPersonFile outright ("iso.slice is
// not a function"), "not-a-date" printed verbatim as
// the last-mentioned day, [] printed an empty day, null
// silently fell back to updatedAt, and "" and 0
// suppressed the line only by accident of falsiness.
// Absent read back as absent, which is the standing
// legitimate read for an optional field: a card never
// invents a last mention, so absence is not a misshape
// (the patch path restamps it on the next write). The
// writers grade the shape by construction
// (upsertContact stamps new Date().toISOString() on
// create and on every patch) - the read fold was the
// one place it rode bare. The readers (listContacts
// and findContactRow - rowToContact's only consumers)
// now grade every returned record through
// assertContactLastMentionedAt beside the standing
// grades (absent passes; a present value passes only
// as a string Date.parse reads to a finite time - the
// createdAt and firstMentionedAt grades' shape: shape
// plus parseability, never a value ruling; anything
// else dies on "Contact lastMentionedAt is not a valid
// timestamp", shape only, never a value), with the
// grade running after both doors' store-touch try
// closes so a shape failure ledgers no contact-failed
// line of its own (failContact skips the ledger for a
// shape-tagged error, the noDraft precedent).
// getContact, draftBlockedFor, updateContact, and
// upsertContact ride the graded reads, so a write
// against a misshapen record fails at its read instead
// of preserving the misshape. rowToContact keeps its
// torn-JSON contract (an unparseable row still reads
// as no contact; only a parsed record is graded).
export function assertContactLastMentionedAt(contact: Contact): void {
  const lastMentionedAt = (contact as { lastMentionedAt?: unknown }).lastMentionedAt;
  if (lastMentionedAt === undefined) return;
  if (typeof lastMentionedAt !== "string" || !Number.isFinite(Date.parse(lastMentionedAt))) {
    const error = new Error("Contact lastMentionedAt is not a valid timestamp") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
// The sourceChats grade (gap found 2026-12-08,
// hourly run 07:04 EST): rowToContact cast each stored
// row's JSON straight to Contact, so sourceChats rode
// the fold ungraded beside the noDraft, name, display,
// note, createdAt, updatedAt, relationship, email,
// phone, handles, notes, special, firstMentionedAt,
// and lastMentionedAt grades, while sourceChats IS
// the person's provenance in SAM's memory -
// renderPersonFile prints it as the "- Source chats:"
// line, and upsertContact's patch path folds the
// stored list into a Set, adds the new chat, and keeps
// the last 20. Proven against the built dist on
// scratch beside one clean control: a contact stored
// with sourceChats 42, "chat-bbb", "", null, true, {},
// [], ["chat-a", 42], [""], or 21 entries read back
// raw through listContacts, unnamed; the bare string
// crashed renderPersonFile outright
// ("contact.sourceChats.join is not a function"), the
// mixed array rendered "- Source chats: chat-a, 42"
// (a number served as a chat id), [""] rendered an
// empty source line, and a patch over the stored bare
// string "chat-xyz" exploded it into
// ["c","h","a","t","-","x","y","z","chat-new"] - the
// Set dedupe iterated the string's characters, so the
// misshape is not just preserved, it is amplified
// into fake provenance. Absent read back as absent,
// which is the standing legitimate read for an
// optional field: a card never invents a source chat,
// so absence is not a misshape. The writers grade the
// shape by construction (create stores [sourceChat]
// only when a source chat is named; patch stores the
// deduped Set capped at slice(-20), so a stored list
// is always 1 to 20 non-empty strings) - the read
// fold was the one place it rode bare. The readers
// (listContacts and findContactRow - rowToContact's
// only consumers) now grade every returned record
// through assertContactSourceChats beside the
// standing grades (absent passes; a present value
// passes only as an array of 1 to 20 strings, each at
// least 1 char - the writers' shape; anything else
// dies on "Contact sourceChats is not a valid contact
// sourceChats", shape only, never a value - source
// chats are the person's provenance and never enter
// an error), with the grade running after both doors'
// store-touch try closes so a shape failure ledgers
// no contact-failed line of its own (failContact
// skips the ledger for a shape-tagged error, the
// noDraft precedent). getContact, draftBlockedFor,
// updateContact, and upsertContact ride the graded
// reads, so a write against a misshapen record fails
// at its read instead of preserving or amplifying
// the misshape. rowToContact keeps its torn-JSON
// contract (an unparseable row still reads as no
// contact; only a parsed record is graded).
export function assertContactSourceChats(contact: Contact): void {
  const sourceChats = (contact as { sourceChats?: unknown }).sourceChats;
  if (sourceChats === undefined) return;
  if (!Array.isArray(sourceChats) || sourceChats.length < 1 || sourceChats.length > 20 || sourceChats.some(c => typeof c !== "string" || c.length < 1)) {
    const error = new Error("Contact sourceChats is not a valid contact sourceChats") as Error & { contactShape?: boolean };
    error.contactShape = true;
    throw error;
  }
}
export function isContactShapeError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { contactShape?: boolean }).contactShape === true;
}
export function contactSlug(name: string): string {
  return (name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}
export function listContacts(root: string): Contact[] {
  if (!storeExists(root)) return [];
  let db: Database.Database;
  try { db = openContactsStore(root); } catch (error) { failContact(root, "read", error); }
  const items: Contact[] = [];
  try {
    const rows = db!.prepare("SELECT data FROM contacts ORDER BY rowid").all() as Array<{ data: string }>;
    for (const row of rows) { const contact = rowToContact(row.data); if (contact) items.push(contact); }
  } catch (error) { failContact(root, "read", error); }
  finally { db!.close(); }
  // The shape grades (assertContactNoDraft,
  // assertContactName, assertContactDisplay,
  // assertContactNote, assertContactCreatedAt,
  // assertContactUpdatedAt,
  // assertContactRelationship,
  // assertContactEmail, assertContactPhone,
  // assertContactHandles, assertContactNotes,
  // assertContactSpecial,
  // assertContactFirstMentionedAt,
  // assertContactLastMentionedAt,
  // assertContactSourceChats) run
  // after the store touch closes, so a shape failure
  // ledgers no contact-failed line of its own.
  for (const contact of items) { assertContactNoDraft(contact); assertContactName(contact); assertContactDisplay(contact); assertContactNote(contact); assertContactCreatedAt(contact); assertContactUpdatedAt(contact); assertContactRelationship(contact); assertContactEmail(contact); assertContactPhone(contact); assertContactHandles(contact); assertContactNotes(contact); assertContactSpecial(contact); assertContactFirstMentionedAt(contact); assertContactLastMentionedAt(contact); assertContactSourceChats(contact); }
  return items;
}
function findContactRow(root: string, slug: string): Contact | null {
  if (!storeExists(root)) return null;
  const db = openContactsStore(root);
  let found: Contact | null = null;
  try {
    const row = db.prepare("SELECT data FROM contacts WHERE name = ?").get(slug) as { data: string } | undefined;
    found = row ? rowToContact(row.data) : null;
  } finally { db.close(); }
  // The shape grades (assertContactNoDraft,
  // assertContactName, assertContactDisplay,
  // assertContactNote, assertContactCreatedAt,
  // assertContactUpdatedAt,
  // assertContactRelationship,
  // assertContactEmail, assertContactPhone,
  // assertContactHandles, assertContactNotes,
  // assertContactSpecial,
  // assertContactFirstMentionedAt,
  // assertContactLastMentionedAt,
  // assertContactSourceChats) run
  // after the store touch closes, so a shape failure
  // ledgers no contact-failed line of its own.
  if (found) { assertContactNoDraft(found); assertContactName(found); assertContactDisplay(found); assertContactNote(found); assertContactCreatedAt(found); assertContactUpdatedAt(found); assertContactRelationship(found); assertContactEmail(found); assertContactPhone(found); assertContactHandles(found); assertContactNotes(found); assertContactSpecial(found); assertContactFirstMentionedAt(found); assertContactLastMentionedAt(found); assertContactSourceChats(found); }
  return found;
}
function insertContactRow(root: string, item: Contact): void {
  const db = openContactsStore(root);
  try { db.prepare("INSERT INTO contacts (name, data) VALUES (?, ?)").run(item.name, JSON.stringify(item)); }
  finally { db.close(); }
}
function updateContactRow(root: string, item: Contact): void {
  const db = openContactsStore(root);
  try { db.prepare("UPDATE contacts SET data = ? WHERE name = ?").run(JSON.stringify(item), item.name); }
  finally { db.close(); }
}
// The store's update door (the updateMini precedent): patch one contact
// by slug through the store's own shape. Returns the updated contact,
// or null when no such contact exists - and a miss on an install with
// no store at all creates nothing.
export function updateContact(root: string, name: string, patch: Partial<Contact>): Contact | null {
  const slug = contactSlug(name);
  if (!slug || !storeExists(root)) return null;
  try {
    const current = findContactRow(root, slug);
    if (!current) return null;
    const next: Contact = { ...current, ...patch, name: current.name };
    updateContactRow(root, next);
    renderAddressBookQuietly(root);
    return next;
  } catch (error) { failContact(root, "write", error); }
}
export function getContact(root: string, name: string): Contact | null {
  const slug = contactSlug(name);
  if (!slug) return null;
  try { return findContactRow(root, slug); }
  catch (error) { failContact(root, "read", error); }
}
export interface ContactUpsertInput {
  name: string;
  note?: string;
  noDraft?: boolean;
  relationship?: string;
  email?: string;
  phone?: string;
  handles?: string[];
  /** Fact lines to APPEND to the person's notes (never a replace). */
  notes?: string[];
  special?: boolean;
  /** The chat this save came from: stamps the mention + source. */
  sourceChat?: string;
}
function cleanField(value: string | undefined, cap: number, label: string): string | undefined {
  if (value === undefined) return undefined;
  const clean = value.trim();
  if (clean.length > cap) throw new Error("Invalid contact " + label);
  return clean ? clean : undefined;
}
export function upsertContact(root: string, input: ContactUpsertInput): Contact {
  const display = (input.name ?? "").trim();
  const slug = contactSlug(display);
  if (!slug || display.length > 120) throw new Error("Invalid contact name");
  const note = (input.note ?? "").trim();
  if (note.length > 2000) throw new Error("Invalid contact note");
  const relationship = cleanField(input.relationship, 200, "relationship");
  const email = cleanField(input.email, 200, "email");
  const phone = cleanField(input.phone, 60, "phone");
  let handles: string[] | undefined;
  if (input.handles !== undefined) {
    handles = input.handles.map(h => (h ?? "").trim()).filter(Boolean);
    if (handles.length > 10 || handles.some(h => h.length > 120)) throw new Error("Invalid contact handles");
    if (!handles.length) handles = undefined;
  }
  let newNotes: string[] | undefined;
  if (input.notes !== undefined) {
    newNotes = input.notes.map(n => (n ?? "").trim()).filter(Boolean);
    if (newNotes.some(n => n.length > 1000)) throw new Error("Invalid contact fact note");
    if (!newNotes.length) newNotes = undefined;
  }
  const now = new Date().toISOString();
  try {
    const found = findContactRow(root, slug);
    if (found) {
      if (input.note !== undefined) found.note = note;
      if (input.noDraft !== undefined) found.noDraft = !!input.noDraft;
      if (relationship !== undefined) found.relationship = relationship;
      if (email !== undefined) found.email = email;
      if (phone !== undefined) found.phone = phone;
      if (handles !== undefined) found.handles = handles;
      if (input.special !== undefined) found.special = !!input.special;
      if (newNotes) found.notes = [...(found.notes ?? []), ...newNotes].slice(-100);
      if (!found.firstMentionedAt) found.firstMentionedAt = found.createdAt;
      if (input.sourceChat) {
        found.lastMentionedAt = now;
        const chats = new Set(found.sourceChats ?? []);
        chats.add(input.sourceChat);
        found.sourceChats = [...chats].slice(-20);
      }
      found.display = display; found.updatedAt = now;
      updateContactRow(root, found);
      recordActivity(root, "owner", "contact", contactUpdatedLedgerSummary(slug, found.noDraft));
      renderAddressBookQuietly(root);
      return found;
    }
    const contact: Contact = {
      name: slug, display, note, noDraft: !!input.noDraft, createdAt: now, updatedAt: now,
      firstMentionedAt: now, lastMentionedAt: now,
      ...(relationship ? { relationship } : {}),
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      ...(handles ? { handles } : {}),
      ...(newNotes ? { notes: newNotes } : {}),
      ...(input.special !== undefined ? { special: !!input.special } : {}),
      ...(input.sourceChat ? { sourceChats: [input.sourceChat] } : {}),
    };
    insertContactRow(root, contact);
    recordActivity(root, "owner", "contact", contactAddedLedgerSummary(slug, contact.noDraft));
    renderAddressBookQuietly(root);
    return contact;
  } catch (error) { failContact(root, "write", error); }
}
export function removeContact(root: string, name: string): boolean {
  const slug = contactSlug(name);
  if (!slug || !storeExists(root)) return false;
  let db: Database.Database;
  try { db = openContactsStore(root); } catch (error) { failContact(root, "write", error); }
  try {
    const result = db!.prepare("DELETE FROM contacts WHERE name = ?").run(slug);
    if (result.changes === 0) return false;
  } catch (error) { failContact(root, "write", error); }
  finally { db!.close(); }
  recordActivity(root, "owner", "contact", contactRemovedLedgerSummary(slug));
  renderAddressBookQuietly(root);
  return true;
}
export function foldContactName(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
/** The ONE source for why an Address Book door cannot
 *  name this contact: a contact name is a registry name a
 *  person types at the CLI contacts doors, and the remove
 *  door rode removeContact alone - no description at all -
 *  so an unknown name, or one typed without its separator
 *  ("JohnnyDavis" for the slug johnny-davis), silently
 *  returned {removed:false}, naming nothing, and at the
 *  door that deletes a person's Address Book entry (their
 *  permission note, their no-drafts mark, their facts)
 *  the owner could not tell a fold or a typo from a
 *  genuinely absent person; and the show door rode
 *  getContact raw, so the same wrong names printed a bare
 *  null and exited 0, at the door the owner uses to read
 *  back one person's entry. Contacts are keyed by slug:
 *  a value whose slug (contactSlug, the door's own rule)
 *  names a registered contact reads no blocker. Anything
 *  else is refused with the value echoed, the registered
 *  contacts named by slug as the registry (a contact's
 *  note, email, phone, handles, and facts never enter a
 *  refusal), and, when exactly one contact slug matches
 *  the bad value folded for case and separators, that
 *  correction. contactRegistryBlocker is the ONE source
 *  over the Address Book registry for both doors, so
 *  they can never drift; contactRemoveBlocker and
 *  contactShowBlocker are its per-door names, findContact
 *  throws the remove door's blocker before anything is
 *  removed, and findContactForShow throws the show door's
 *  before anything is read back. removeContact keeps its
 *  boolean contract (false on a miss) and getContact its
 *  null contract for internal callers - the store seam
 *  stays permissive by design. Null means the contact can
 *  be named. */
function contactRegistryBlocker(root: string, name: string): string | null {
  const known = listContacts(root);
  const slug = contactSlug(name ?? "");
  if (slug && known.some(c => c.name === slug)) return null;
  const target = foldContactName(name ?? "");
  const matches = target ? known.filter(c => foldContactName(c.name) === target) : [];
  const fix = matches.length === 1 ? matches[0]! : null;
  const registry = known.length ? known.map(c => c.name).join(", ") : "none registered";
  return "Contact not found: \"" + String(name) + "\". Contacts: " + registry
    + (fix ? ". Did you mean \"" + fix.name + "\"?" : "");
}
export function contactRemoveBlocker(root: string, name: string): string | null {
  return contactRegistryBlocker(root, name);
}
export function findContact(root: string, name: string): Contact {
  const found = getContact(root, name);
  if (!found) throw new Error(contactRemoveBlocker(root, name) ?? ("Contact not found: " + name));
  return found;
}
export function contactShowBlocker(root: string, name: string): string | null {
  return contactRegistryBlocker(root, name);
}
export function findContactForShow(root: string, name: string): Contact {
  const found = getContact(root, name);
  if (!found) throw new Error(contactShowBlocker(root, name) ?? ("Contact not found: " + name));
  return found;
}
// The ONE writers for the contact ledger lines: an add, an
// update, and a remove each ledger exactly one of these
// shapes (the slug, plus the " (no drafts)" suffix on an add
// or update whose contact carries the noDraft mark; a remove
// never carries it), so the writers and the scorecard's
// parser below can never drift.
export function contactAddedLedgerSummary(slug: string, noDraft: boolean): string {
  return "Added contact " + slug + (noDraft ? " (no drafts)" : "");
}
export function contactUpdatedLedgerSummary(slug: string, noDraft: boolean): string {
  return "Updated contact " + slug + (noDraft ? " (no drafts)" : "");
}
export function contactRemovedLedgerSummary(slug: string): string {
  return "Removed contact " + slug;
}

// The contact scorecard (2026-11-19, the measured-proof
// series): contact changes have ledgered as "contact" lines
// in the three fixed shapes above since the Address Book
// landed, but the class was never folded, so how the owner's
// people file actually moves - adds against updates against
// removes, and how many of the touched contacts carry the
// one hard rule (no drafts) - was invisible in aggregate.
// This text folds the whole ledger's contact lines to counts
// only, on ONE line: the added, updated, and removed counts,
// the summed no-drafts count, and the total. The slug is
// parsed only to validate the fixed shape and is never
// printed, and no distinct-slug count is taken - a slug is a
// person's name and does not belong in a trending surface.
// A summary matching no fixed shape counts toward the total
// and the unparseable count only, and is never printed. The
// verdict is attention only when a line is unparseable, else
// clear - contact changes are the healthy case, not news by
// themselves. No stamp, no actor, no slug, and no verbatim
// summary enters the text, so a day no contact changes is
// byte-identical and P3-silent, and a malformed line or a
// mix shift is the news. A pure read: it creates nothing,
// spends no model call, and touches no contact - the ledger
// and the store are untouched.
export function parseContactSummary(summary: string): { action: "added" | "updated" | "removed"; noDraft: boolean } | null {
  const m = /^(Added|Updated|Removed) contact \S+( \(no drafts\))?$/.exec(summary);
  if (!m) return null;
  if (m[1] === "Removed" && m[2]) return null;
  const action = m[1] === "Added" ? "added" : m[1] === "Updated" ? "updated" : "removed";
  return { action, noDraft: !!m[2] };
}
export function contactScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "contact" });
  let added = 0;
  let updated = 0;
  let removed = 0;
  let noDrafts = 0;
  let unparseable = 0;
  for (const line of lines) {
    const parsed = parseContactSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    if (parsed.action === "added") added += 1;
    else if (parsed.action === "updated") updated += 1;
    else removed += 1;
    if (parsed.noDraft) noDrafts += 1;
  }
  const parts: string[] = [];
  parts.push("Contacts: " + (unparseable > 0 ? "attention" : "clear"));
  parts.push(String(added) + " added");
  parts.push(String(updated) + " updated");
  parts.push(String(removed) + " removed");
  parts.push(String(noDrafts) + " no-drafts");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

// The one hard rule a note can carry: this person never gets a draft.
export function draftBlockedFor(root: string, name: string): Contact | null {
  const contact = getContact(root, name);
  return contact && contact.noDraft ? contact : null;
}

// ----------------------------------------------------------------
// Address Book: offer bookkeeping + the people-file face of the store.
// ----------------------------------------------------------------

// The one-time offer (the ambiguous-case fallback): when a person
// comes up with a possible-but-unclear fact, SAM may offer ONCE to
// save them. The offer and the owner's answer are recorded here, in
// the same store, so "never offer again after a no" is a fact the
// runtime can check, not a hope about the model's memory. A person
// with an entry needs no offer; a person with no entry and no row
// here has never been offered.
export type ContactOfferState = "offered" | "declined";
export function contactOfferState(root: string, name: string): ContactOfferState | null {
  const slug = contactSlug(name);
  if (!slug || !storeExists(root)) return null;
  try {
    const db = openContactsStore(root);
    try {
      const row = db.prepare("SELECT state FROM contact_offers WHERE name = ?").get(slug) as { state: string } | undefined;
      return row && (row.state === "offered" || row.state === "declined") ? row.state : null;
    } finally { db.close(); }
  } catch (error) { failContact(root, "read", error); }
}
export function recordContactOffer(root: string, name: string, state: ContactOfferState): void {
  const slug = contactSlug(name);
  if (!slug) throw new Error("Invalid contact name");
  try {
    const db = openContactsStore(root);
    try {
      db.prepare("INSERT INTO contact_offers (name, state, at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET state = excluded.state, at = excluded.at")
        .run(slug, state, new Date().toISOString());
    } finally { db.close(); }
  } catch (error) { failContact(root, "write", error); }
}

// Closeness order for every people surface (index, list, recall):
// special people first, then most recently mentioned, then name.
export function addressBookOrder(items: Contact[]): Contact[] {
  const stamp = (c: Contact): string => c.lastMentionedAt ?? c.updatedAt ?? c.createdAt ?? "";
  return [...items].sort((a, b) =>
    Number(b.special ?? false) - Number(a.special ?? false)
    || stamp(b).localeCompare(stamp(a))
    || a.display.localeCompare(b.display));
}

export function addressBookDir(root: string): string { return join(resolve(root), ".sam", "address-book"); }
export function personFilePath(root: string, slug: string): string { return join(addressBookDir(root), slug + ".md"); }

function day(iso: string | undefined): string { return iso ? iso.slice(0, 10) : ""; }
export function renderPersonFile(contact: Contact): string {
  const lines: string[] = ["# " + contact.display + (contact.special ? " ★" : ""), ""];
  if (contact.special) lines.push("★ Special: inner circle", "");
  if (contact.relationship) lines.push("- Relationship: " + contact.relationship);
  if (contact.email) lines.push("- Email: " + contact.email);
  if (contact.phone) lines.push("- Phone: " + contact.phone);
  if (contact.handles?.length) lines.push("- Handles: " + contact.handles.join(", "));
  const first = contact.firstMentionedAt ?? contact.createdAt;
  if (first) lines.push("- First mentioned: " + day(first));
  const last = contact.lastMentionedAt ?? contact.updatedAt;
  if (last) lines.push("- Last mentioned: " + day(last));
  if (contact.sourceChats?.length) lines.push("- Source chats: " + contact.sourceChats.join(", "));
  if (contact.notes?.length) {
    lines.push("", "## Notes", "");
    for (const fact of contact.notes) lines.push("- " + fact);
  }
  if (contact.note || contact.noDraft) {
    lines.push("", "## Permission note", "");
    if (contact.note) lines.push(contact.note);
    if (contact.noDraft) lines.push("NO DRAFTS: never draft anything to this person.");
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
export function renderAddressBookIndex(items: Contact[]): string {
  const lines: string[] = [
    "# Address Book",
    "",
    "The owner's people file: one page per person, closest first. ★ marks the special people, the inner circle, and they sit on top.",
    "",
  ];
  if (!items.length) lines.push("No one is in the Address Book yet. People land here as they come up in conversation, with the facts the owner actually stated.");
  for (const contact of addressBookOrder(items)) {
    const detail = [contact.relationship, contact.email ?? contact.phone].filter(Boolean).join(" · ");
    lines.push("- " + (contact.special ? "★ " : "") + "**" + contact.display + "**" + (detail ? " — " + detail : "") + " (" + contact.name + ".md)");
  }
  return lines.join("\n") + "\n";
}
// The files are generated, never hand-edited by any code path: a
// render rewrites every person's page plus the index from the
// store's current rows and deletes pages whose person is gone, so
// the directory can never drift from the store. The CLI export
// verb and every store mutation ride this one door.
export function writeAddressBook(root: string): { dir: string; people: number } {
  const items = listContacts(root);
  const dir = addressBookDir(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keep = new Set<string>(["INDEX.md"]);
  for (const contact of items) {
    keep.add(contact.name + ".md");
    writeFileSync(personFilePath(root, contact.name), renderPersonFile(contact), { mode: 0o600 });
  }
  writeFileSync(join(dir, "INDEX.md"), renderAddressBookIndex(items), { mode: 0o600 });
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".md") && !keep.has(entry)) { try { unlinkSync(join(dir, entry)); } catch { /* a stale page that will not die is untidy, not fatal */ } }
  }
  return { dir, people: items.length };
}
// Mutations re-render in the same act; a render failure never
// unmakes the store write (the store is the truth), but it is
// never silent either: one address-book-failed line, and the CLI
// export verb is the standing repair.
/** The reason an address-book-failed line carries (census
 * sprint 2026-11-17): the quiet Address Book render took
 * error.message alone, discarding error.cause. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no contact content ever enters the line. */
export function addressBookFailureReason(error: unknown): string {
  return errorReason(error);
}

/** The ONE writer for an address-book-failed line (2026-11-22):
 * the quiet render's failure summary, extracted byte-identical
 * from the inline shape renderAddressBookQuietly ledgered, so
 * the seam and the scorecard's parser below can never drift.
 * The line carries one fixed head and the reason, capped at
 * 200 chars whole; there is no phase - the render is the only
 * Address Book write that can fail quietly. */
export function addressBookFailureSummary(reason: string): string {
  return ("Address Book write failed: " + reason).slice(0, 200);
}

// The address book failed history scorecard (2026-11-22, the
// measured-proof series): the quiet Address Book render ledgers
// every failure as an "address-book-failed" line through the
// ONE writer above - but the class was never folded, so how
// often the people file's human-readable face failed to render
// (leaving the directory stale against the store, which stays
// the truth) was invisible in aggregate. The parser learns only
// the one fixed head the seam writes; a reason is consumed and
// never printed, and a line from any other kind never parses.
// The fold is counts only: no stamp, no actor, no reason, and
// no verbatim summary.
export function parseAddressBookFailedSummary(summary: string): { matched: true } | null {
  const m = /^Address Book write failed: ([\s\S]+)$/.exec(summary);
  if (!m) return null;
  const reason = m[1] ?? "";
  if (!reason.trim()) return null;
  return { matched: true };
}

export function addressBookFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "address-book-failed" });
  let failed = 0;
  let unparseable = 0;
  for (const line of lines) {
    const parsed = parseAddressBookFailedSummary(line.summary);
    if (parsed) {
      failed += 1;
      continue;
    }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Address Book failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

function renderAddressBookQuietly(root: string): void {
  try { writeAddressBook(root); }
  catch (error) {
    const reason = addressBookFailureReason(error);
    try { recordActivity(root, "sam", "address-book-failed", addressBookFailureSummary(reason)); } catch { /* the ledger never breaks a write */ }
  }
}
