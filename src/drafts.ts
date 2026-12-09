import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { readActivity, recordActivity } from "./activity.js";
import { draftBlockedFor } from "./contacts.js";
import { errorReason } from "./error-reason.js";
import { ChatStore } from "./chats.js";

// Outbound drafts (P12): SAM writes on the owner's behalf, but a draft is
// where its power stops. A draft is a record in SAM's own store - there is
// deliberately NO send function in this module or anywhere behind it. The
// owner reads the draft in the dashboard or by CLI, copies it, and sends it
// from their own account with their own hand. Creation refuses outright for
// a contact whose permission note says no drafts.
export interface Draft {
  id: string; actor: string; to: string; channel: string; subject: string | null;
  body: string; status: "draft"; createdAt: string; via: "cli" | "proposal";
}
const CHANNELS = ["email", "text", "message", "letter", "other"];
function draftsPath(root: string): string { return join(resolve(root), ".sam", "drafts.json"); }
function draftsDbFile(root: string): string { return join(resolve(root), ".sam", "drafts.db"); }
// State convergence (UNIFICATION item 4, nineteenth store): the drafts
// store is SQLite (.sam/drafts.db, the contacts pattern), one row per
// draft keyed by its id holding the draft's full JSON, rowid order = the
// old file order. The old drafts.json was rewritten whole on every create
// and every discard, with writers in the CLI and in every process that
// executes an approved draft proposal through the ONE gate, so two
// writers holding the same snapshot silently lost the second one's
// change: an approved draft could vanish, or a discarded draft could
// resurrect in the owner console looking sendable. Here each mutation is
// a single-row INSERT or DELETE, and connections carry a busy_timeout so
// a writer waits out a peer's transaction instead of dying on "database
// is locked". First open imports a legacy drafts.json in file order and
// renames it drafts.json.migrated - imported, never deleted; a malformed
// file or a non-array payload imports nothing and is left in place (the
// migrated shape reads it as no drafts, exactly the old forgiving
// contract). A pure read on an install with neither file creates
// nothing. The P9 backup snapshots every .sam/*.db generically, so the
// migrated store is carried with no backup change.
function openDraftsStore(root: string): Database.Database {
  const dir = join(resolve(root), ".sam");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("Unsafe SAM state directory");
  const db = openDatabase(draftsDbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  migrateLegacyDrafts(db, root);
  return db;
}
function migrateLegacyDrafts(db: Database.Database, root: string): void {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM drafts").get() as { n: number };
  if (n > 0) return;
  const file = draftsPath(root);
  if (!existsSync(file)) return;
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (!Array.isArray(data)) return;
  const insert = db.prepare("INSERT OR IGNORE INTO drafts (id, data) VALUES (?, ?)");
  const importAll = db.transaction((rows: unknown[]) => {
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const draft = raw as Partial<Draft>;
      if (typeof draft.id !== "string" || !draft.id) continue;
      insert.run(draft.id, JSON.stringify(draft));
    }
  });
  importAll(data);
  renameSync(file, file + ".migrated");
}
function rowToDraft(data: string): Draft | null {
  try { const value: unknown = JSON.parse(data); return value && typeof value === "object" ? value as Draft : null; }
  catch { return null; }
}
// Draft status grading (gap found 2026-12-08, hourly run
// 12:04 EST): rowToDraft cast each stored row's JSON
// straight to Draft, and this module carried no field
// grade at all, so status rode the fold ungraded while
// status IS the draft's P12 line - the module's whole
// doctrine is that a draft is where SAM's power stops
// (there is deliberately no send function anywhere behind
// it; the owner copies the text out and sends it with
// their own hand), the type is the literal "draft",
// createDraft writes that literal, and updateDraft forces
// it on every patch ("a draft stays a draft"). Proven
// against the built dist on scratch beside one clean
// control in that run's research: drafts stored with
// status "sent", 42, "", null, true, {}, [], "Draft", or
// " draft" all read back raw through listDrafts and
// getDraft unnamed - a stored "sent" serves into the CLI
// drafts views and the dashboard status payload as a
// claim that the owner's outbound words were sent, a
// state SAM can never produce. The legacy migration
// imports drafts.json rows checking only a non-empty
// string id, so a pre-grade record or a hand edit of the
// data column reaches the fold intact. The readers
// (listDrafts, findDraftRow - rowToDraft's only
// consumers) now grade every returned record through
// assertDraftStatus: status is exactly "draft", the
// writers' only shape; anything else dies on "Draft
// status is not a valid draft status", shape only, never
// a value, no draft-failed ledger line of its own - the
// grades run after the store touch closes, and the row
// seam tags its grade error ledgered so the getDraft /
// updateDraft failDraft wrappers rethrow it without
// counting a store failure that never happened.
// rowToDraft keeps its torn-JSON contract. This opens
// the drafts registry grading series; the remaining
// fields are later seams, one per run.
export function assertDraftStatus(draft: Draft): void {
  if (draft.status !== "draft") throw new Error("Draft status is not a valid draft status");
}
// Draft actor grading (gap found 2026-12-08, hourly run
// 13:04 EST): rowToDraft cast each stored row's JSON
// straight to Draft, so actor rode the fold ungraded
// beside the status grade while actor IS the draft's
// attribution: listDrafts returns it raw into the CLI
// drafts views and the dashboard status payload,
// describeDraft prints it in registry refusals, and
// createDraft's ledger line carries the actor as its
// ledger actor, so a stored misshape accounts a draft
// to no real profile or to a phantom one. Proven
// against the built dist on scratch beside one clean
// control in that run's research: drafts stored with
// actor "../escape", "Sam", "SAM", "", 42, null, true,
// {}, [], " sam", "a b", "-bad", or "9bad" all read
// back raw through listDrafts and getDraft unnamed.
// The writers' only shape is createDraft's own
// validation (a string matching the profile pattern
// below; "sam" matches it, its separate check there is
// redundant), and the ONE gate's draft executor names
// its actor by construction. The legacy migration
// imports drafts.json rows checking only a non-empty
// string id, so a pre-grade record or a hand edit of
// the data column reaches the fold intact. The readers
// (listDrafts, findDraftRow - rowToDraft's only
// consumers) now grade every returned record through
// assertDraftActor beside assertDraftStatus, in the
// same positions that grade occupies: anything else
// dies on "Draft actor is not a valid draft actor",
// shape only, never a value, no draft-failed ledger
// line of its own - the grades run after the store
// touch closes, and the row seam tags its grade error
// ledgered so the getDraft / updateDraft failDraft
// wrappers rethrow it without counting a store
// failure that never happened. A well-formed actor
// naming a removed profile keeps its standing read
// (the draftProfileBlocker precedent: createDraft is
// deliberately not registry-gated, so this grade is
// shape, not registry existence). rowToDraft keeps
// its torn-JSON contract. This is the drafts registry
// grading series' second field.
const DRAFT_ACTOR_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export function assertDraftActor(draft: Draft): void {
  if (typeof draft.actor !== "string" || !DRAFT_ACTOR_PATTERN.test(draft.actor)) throw new Error("Draft actor is not a valid draft actor");
}
// Draft to grading (gap found 2026-12-08, hourly run
// 14:04 EST): rowToDraft cast each stored row's JSON
// straight to Draft, so to rode the fold ungraded
// beside the status and actor grades while to IS the
// draft's recipient: listDrafts returns it raw into
// the CLI drafts views and the dashboard status
// payload, createDraft's ledger line is "Drafted
// <channel> to <to>" (the draft scorecard parses that
// line), and createDraft's no-drafts contact fence
// (draftBlockedFor) keys on the recipient name, so a
// stored misshape names nobody the fence or the owner
// can account for. Proven against the built dist on
// scratch beside one clean control in that run's
// research: drafts stored with to "", "  padded  ",
// " lead", "trail ", 42, null, true, {}, [], or a
// 121-char string all read back raw through
// listDrafts and getDraft unnamed. The writers' only
// shape is draftShapeBlocker's recipient rule, which
// createDraft enforces at write time (a string that
// is its own trim, 1 to 120 chars; createDraft stores
// the trimmed value), and the ONE gate's draft
// executor names its recipient through that same
// shape at proposal time. The legacy migration
// imports drafts.json rows checking only a non-empty
// string id, so a pre-grade record or a hand edit of
// the data column reaches the fold intact. The
// readers (listDrafts, findDraftRow - rowToDraft's
// only consumers) now grade every returned record
// through assertDraftTo beside assertDraftStatus and
// assertDraftActor, in the same positions those
// grades occupy: anything else dies on "Draft to is
// not a valid draft recipient", shape only, never a
// value, no draft-failed ledger line of its own - the
// grades run after the store touch closes, and the
// row seam tags its grade error ledgered so the
// getDraft / updateDraft failDraft wrappers rethrow
// it without counting a store failure that never
// happened. rowToDraft keeps its torn-JSON contract.
// This is the drafts registry grading series' third
// field.
export function assertDraftTo(draft: Draft): void {
  if (typeof draft.to !== "string" || draft.to !== draft.to.trim() || draft.to.length < 1 || draft.to.length > 120) throw new Error("Draft to is not a valid draft recipient");
}
// Draft channel grading (gap found 2026-12-08, hourly
// run 15:04 EST): rowToDraft cast each stored row's
// JSON straight to Draft, so channel rode the fold
// ungraded beside the status, actor, and to grades
// while channel IS the draft's bucket: listDrafts
// returns it raw into the CLI drafts views and the
// dashboard status payload, describeDraft prints it
// in registry refusals, and the draft scorecard
// buckets drafts by channel (the five names in this
// module's CHANNELS registry), so a stored misshape
// files the draft in no bucket the scorecard, the
// dashboard, or the owner ever reads. Proven against
// the built dist on scratch beside one clean control
// in that run's research: drafts stored with channel
// "sms", "Email", "EMAIL", " email", "email ", "",
// 42, null, true, {}, [], "e mail", or "e-mail" all
// read back raw through listDrafts and getDraft
// unnamed. The writers' only stored shape is
// createDraft's normalization (the channel is
// trimmed and lowercased, then draftShapeBlocker /
// draftChannelBlocker refuses anything whose
// measured value is not one of the five CHANNELS;
// an absent channel stores the "message" default),
// so every record the writers store carries exactly
// one of the five names. The legacy migration
// imports drafts.json rows checking only a non-empty
// string id, so a pre-grade record or a hand edit of
// the data column reaches the fold intact. The
// readers (listDrafts, findDraftRow - rowToDraft's
// only consumers) now grade every returned record
// through assertDraftChannel beside assertDraftStatus,
// assertDraftActor, and assertDraftTo, in the same
// positions those grades occupy: anything else dies
// on "Draft channel is not a valid draft channel",
// shape only, never a value, no draft-failed ledger
// line of its own - the grades run after the store
// touch closes, and the row seam tags its grade
// error ledgered so the getDraft / updateDraft
// failDraft wrappers rethrow it without counting a
// store failure that never happened. rowToDraft
// keeps its torn-JSON contract. This is the drafts
// registry grading series' fourth field.
export function assertDraftChannel(draft: Draft): void {
  if (typeof draft.channel !== "string" || !CHANNELS.includes(draft.channel)) throw new Error("Draft channel is not a valid draft channel");
}
// Draft subject grading (gap found 2026-12-08, hourly
// run 16:04 EST): rowToDraft cast each stored row's
// JSON straight to Draft, so subject rode the fold
// ungraded beside the status, actor, to, and channel
// grades while subject IS the draft's headline:
// listDrafts returns it raw into the CLI drafts views
// and the dashboard status payload, and createDraft's
// ledger line carries it ("Drafted <channel> to <to>:
// <subject>", the line the draft scorecard parses), so
// a stored misshape serves as the headline of the
// owner's outbound words and rides the ledger summary
// shape downstream. Proven against the built dist on
// scratch beside one clean control in this run's
// research: drafts stored with subject "", "  padded
// ", " lead", "trail ", 42, true, {}, [], or a
// 201-char string all read back raw through listDrafts
// and getDraft unnamed. The writers' only stored
// shape is createDraft's normalization: the subject
// is trimmed, an empty trimmed value stores null, and
// draftShapeBlocker refuses a subject whose trimmed
// length exceeds 200, so every record the writers
// store carries either null or a string that is its
// own trim, 1 to 200 chars. The legacy migration
// imports drafts.json rows checking only a non-empty
// string id, so a pre-grade record or a hand edit of
// the data column reaches the fold intact. The
// readers (listDrafts, findDraftRow - rowToDraft's
// only consumers) now grade every returned record
// through assertDraftSubject beside assertDraftStatus,
// assertDraftActor, assertDraftTo, and
// assertDraftChannel, in the same positions those
// grades occupy: anything else dies on "Draft subject
// is not a valid draft subject", shape only, never a
// value, no draft-failed ledger line of its own - the
// grades run after the store touch closes, and the
// row seam tags its grade error ledgered so the
// getDraft / updateDraft failDraft wrappers rethrow
// it without counting a store failure that never
// happened. rowToDraft keeps its torn-JSON contract.
// This is the drafts registry grading series' fifth
// field.
export function assertDraftSubject(draft: Draft): void {
  if (draft.subject !== null && (typeof draft.subject !== "string" || draft.subject !== draft.subject.trim() || draft.subject.length < 1 || draft.subject.length > 200)) throw new Error("Draft subject is not a valid draft subject");
}
// Draft body grading (gap found 2026-12-08, hourly
// run 17:04 EST): rowToDraft cast each stored row's
// JSON straight to Draft, so body rode the fold
// ungraded beside the status, actor, to, channel, and
// subject grades while body IS the draft itself: the
// owner's outbound words, the text listDrafts returns
// into the CLI drafts views and the dashboard status
// payload for the owner to copy out and send with
// their own hand (P12: there is deliberately no send
// function behind a draft). Proven against the built
// dist on scratch beside one clean control in this
// run's research: drafts stored with body "", "  padded
// ", " lead", 42, null, true, {}, [], or an 8001-char
// string all read back raw through listDrafts and
// getDraft unnamed. The writers' only stored shape is
// createDraft's normalization: the body is trimmed,
// and draftShapeBlocker refuses an empty trimmed body
// or one whose trimmed length exceeds 8000, so every
// record the writers store carries a string that is
// its own trim, 1 to 8000 chars. The legacy migration
// imports drafts.json rows checking only a non-empty
// string id, so a pre-grade record or a hand edit of
// the data column reaches the fold intact. The
// readers (listDrafts, findDraftRow - rowToDraft's
// only consumers) now grade every returned record
// through assertDraftBody beside assertDraftStatus,
// assertDraftActor, assertDraftTo, assertDraftChannel,
// and assertDraftSubject, in the same positions those
// grades occupy: anything else dies on "Draft body is
// not a valid draft body", shape only, never a value,
// no draft-failed ledger line of its own - the grades
// run after the store touch closes, and the row seam
// tags its grade error ledgered so the getDraft /
// updateDraft failDraft wrappers rethrow it without
// counting a store failure that never happened.
// rowToDraft keeps its torn-JSON contract. This is
// the drafts registry grading series' sixth field.
export function assertDraftBody(draft: Draft): void {
  if (typeof draft.body !== "string" || draft.body !== draft.body.trim() || draft.body.length < 1 || draft.body.length > 8000) throw new Error("Draft body is not a valid draft body");
}
// Draft createdAt grading (gap found 2026-12-08, hourly
// run 18:04 EST): rowToDraft cast each stored row's
// JSON straight to Draft, so createdAt rode the fold
// ungraded beside the status, actor, to, channel,
// subject, and body grades while createdAt IS the
// draft's creation stamp: listDrafts returns it raw
// into the CLI drafts views and the dashboard status
// payload, describeDraft prints it in registry
// refusals ("created <createdAt>"), and readers sort
// and slice on it as a timestamp, so a stored misshape
// serves as a false creation time for the owner's
// outbound words. Proven against the built dist on
// scratch beside one clean control in this run's
// research: drafts stored with createdAt 42, "",
// "not-a-date", null, true, {}, [], or absent all read
// back raw through listDrafts AND getDraft unnamed.
// The writers' only stored shape is createDraft's
// stamp: a new Date().toISOString() at creation, so
// every record the writers store carries a string
// Date.parse reads to a finite time. The legacy
// migration imports drafts.json rows checking only a
// non-empty string id, so a pre-grade record or a hand
// edit of the data column reaches the fold intact.
// The readers (listDrafts, findDraftRow - rowToDraft's
// only consumers) now grade every returned record
// through assertDraftCreatedAt beside assertDraftStatus,
// assertDraftActor, assertDraftTo, assertDraftChannel,
// assertDraftSubject, and assertDraftBody, in the same
// positions those grades occupy: anything else dies on
// "Draft createdAt is not a valid timestamp", shape
// only, never a value, no draft-failed ledger line of
// its own - the grades run after the store touch
// closes, and the row seam tags its grade error
// ledgered so the getDraft / updateDraft failDraft
// wrappers rethrow it without counting a store failure
// that never happened. rowToDraft keeps its torn-JSON
// contract. This is the drafts registry grading series'
// seventh field.
export function assertDraftCreatedAt(draft: Draft): void {
  if (typeof draft.createdAt !== "string" || !Number.isFinite(Date.parse(draft.createdAt))) throw new Error("Draft createdAt is not a valid timestamp");
}
// Draft via grading (gap found 2026-12-08, hourly
// run 19:04 EST): rowToDraft cast each stored row's
// JSON straight to Draft, so via rode the fold
// ungraded beside the status, actor, to, channel,
// subject, body, and createdAt grades while via IS
// the draft's origin: the record of HOW the owner's
// outbound words entered the store - typed at the
// CLI by the owner's own hand, or executed through
// the ONE approval gate from an approved proposal
// (actions.ts) - and listDrafts returns it raw into
// the CLI drafts views and the dashboard status
// payload, so a stored misshape claims an origin
// SAM never produced for a draft, or none at all.
// Proven against the built dist on scratch beside
// one clean control in this run's research: drafts
// stored with via "dashboard", "CLI", "Proposal",
// "", " cli", 42, null, true, {}, [], or absent all
// read back raw through listDrafts AND getDraft
// unnamed. The writers' only stored shapes are the
// two literals: the CLI create door passes "cli",
// the ONE gate's draft executor passes "proposal",
// and createDraft defaults an absent via to "cli",
// so every record the writers store carries exactly
// one of the two. The legacy migration imports
// drafts.json rows checking only a non-empty string
// id, so a pre-grade record or a hand edit of the
// data column reaches the fold intact. The readers
// (listDrafts, findDraftRow - rowToDraft's only
// consumers) now grade every returned record
// through assertDraftVia beside assertDraftStatus,
// assertDraftActor, assertDraftTo, assertDraftChannel,
// assertDraftSubject, assertDraftBody, and
// assertDraftCreatedAt, in the same positions those
// grades occupy: anything else dies on "Draft via
// is not a valid draft origin", shape only, never a
// value, no draft-failed ledger line of its own -
// the grades run after the store touch closes, and
// the row seam tags its grade error ledgered so the
// getDraft / updateDraft failDraft wrappers rethrow
// it without counting a store failure that never
// happened. rowToDraft keeps its torn-JSON
// contract. This is the drafts registry grading
// series' eighth field; the remaining field (id) is
// the final seam, a later run.
export function assertDraftVia(draft: Draft): void {
  if (draft.via !== "cli" && draft.via !== "proposal") throw new Error("Draft via is not a valid draft origin");
}
// Draft id grading (gap found 2026-12-08, hourly
// run 20:04 EST): rowToDraft cast each stored row's
// JSON straight to Draft, so id rode the fold
// ungraded beside the status, actor, to, channel,
// subject, body, createdAt, and via grades while id
// IS the draft's key: the store's primary key, the
// only handle the CLI show / remove doors and the
// draft registry gates address a draft by,
// describeDraft leads with it in registry refusals,
// and findDraftRow looks a row up by its id column -
// so a stored record whose data id is misshapen
// claims a key that is not the key of the row that
// holds it, or no key at all, and listDrafts returns
// it raw into the CLI drafts views and the dashboard
// status payload under that false key. Proven
// against the built dist on scratch beside one clean
// control in this run's research: drafts stored with
// id 42, "", "   ", " padded", "padded ", null,
// true, {}, [], or absent all read back raw through
// listDrafts AND getDraft unnamed. The writers' only
// stored shape is a real key: createDraft stamps a
// randomUUID, updateDraft forces the current id on
// every patch ("the id and status are immutable"),
// and the legacy migration imports drafts.json rows
// checking only a non-empty string id - so every
// record the writers store carries a string that is
// its own trim and at least one character, the same
// shape this codebase's other id grades measure
// (bindings, heartbeat jobs). The legacy migration
// still imports rows checking only a non-empty
// string id, so a pre-grade record or a hand edit of
// the data column reaches the fold intact. The
// readers (listDrafts, findDraftRow - rowToDraft's
// only consumers) now grade every returned record
// through assertDraftId beside assertDraftStatus,
// assertDraftActor, assertDraftTo, assertDraftChannel,
// assertDraftSubject, assertDraftBody,
// assertDraftCreatedAt, and assertDraftVia, in the
// same positions those grades occupy: anything else
// dies on "Draft id is not a valid draft id", shape
// only, never a value, no draft-failed ledger line
// of its own - the grades run after the store touch
// closes, and the row seam tags its grade error
// ledgered so the getDraft / updateDraft failDraft
// wrappers rethrow it without counting a store
// failure that never happened. rowToDraft keeps its
// torn-JSON contract. This is the drafts registry
// grading series' ninth and final field.
export function assertDraftId(draft: Draft): void {
  if (typeof draft.id !== "string" || draft.id !== draft.id.trim() || draft.id.length < 1) throw new Error("Draft id is not a valid draft id");
}
function storeExists(root: string): boolean {
  return existsSync(draftsDbFile(root)) || existsSync(draftsPath(root));
}
// Failure visibility (gap found 2026-11-14, hourly run
// 16:04 EST): the draft store is SAM's outbound drafting
// surface (P12: stored text the owner copies out and sends
// with their own hand; there is deliberately no send
// function), and every touch opened it raw. listDrafts
// rides the dashboard status build and the CLI drafts
// views; getDraft rides the CLI show view; createDraft is
// the CLI create path and the ONE gate's draft executor;
// updateDraft / removeDraft are the update and discard
// doors. A dead drafts.db threw into whichever catch
// happened to wrap the call with the seam unnamed, and no
// draft-failed kind existed, so the class was uncountable.
// Now the store's touches own their failure (the contacts /
// pairing precedent): a failed touch ledgers ONE
// draft-failed line (phase read for listDrafts / getDraft,
// write for createDraft / updateDraft / removeDraft; actor
// sam; the verbatim reason collapsed and capped; never any
// draft record - a draft's recipient, subject, and body are
// the owner's outbound words, not failure data), tags the
// error, and rethrows exactly, so every caller's handling
// is unchanged and reads still fail closed (never folded
// as no drafts, which would hide drafts the owner still
// means to send). Validation errors (bad recipient /
// channel / subject / body / actor) and the noDraft
// refusal are not store failures and ledger nothing, and a
// contact-tagged error from createDraft's block check
// rethrows with no draft line - that touch already
// ledgered its one contact-failed line at its own seam.
// An absent store still reads as no drafts with no line
// and creates nothing, and torn row payloads still parse
// forgiving - only the store touch is guarded.
export type DraftPhase = "read" | "write";

export function draftFailureSummary(phase: DraftPhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Draft " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a draft-failed line carries (census sprint
 * 2026-11-17): recordDraftFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function draftFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordDraftFailure(root: string, phase: DraftPhase, error: unknown): void {
  const reason = draftFailureReason(error);
  recordActivity(root, "sam", "draft-failed", draftFailureSummary(phase, reason));
}

// The draft failed history scorecard (2026-11-23, the
// measured-proof series): the draft store ledgers every failed
// store touch as a "draft-failed" line through the ONE writer
// above (draftFailureSummary, one fixed shape: "Draft <phase>
// failed: <reason>", phases read / write, ledger actor sam
// always) - but the class was never folded, so how often the
// outbound drafting surface itself died was invisible in
// aggregate. The parser learns only the writer's fixed shape:
// one of the two phases and a non-empty reason, the reason
// consumed and never printed. A line from any other kind never
// parses. The fold is counts only: no stamp, no phase name
// beyond the fixed per-phase counts, no reason, no verbatim
// summary, and no draft content (a draft's recipient, subject,
// and body are the owner's outbound words, never failure data).
export function parseDraftFailedSummary(summary: string): { phase: DraftPhase } | null {
  const m = /^Draft (read|write) failed: ([\s\S]+)$/.exec(summary);
  if (!m) return null;
  const reason = m[2] ?? "";
  if (!reason.trim()) return null;
  return { phase: m[1] as DraftPhase };
}

export function draftFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "draft-failed" });
  let failed = 0;
  let read = 0;
  let write = 0;
  let unparseable = 0;
  for (const line of lines) {
    const parsed = parseDraftFailedSummary(line.summary);
    if (parsed) { failed += 1; if (parsed.phase === "read") read += 1; else write += 1; continue; }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Draft failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(read) + " read");
  parts.push(String(write) + " write");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

function tagDraftLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { draftLedgered?: boolean }).draftLedgered = true;
  }
}

export function isDraftLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { draftLedgered?: boolean }).draftLedgered === true;
}

function failDraft(root: string, phase: DraftPhase, error: unknown): never {
  if (!isDraftLedgered(error)) recordDraftFailure(root, phase, error);
  tagDraftLedgered(error);
  throw error;
}
export function listDrafts(root: string): Draft[] {
  if (!storeExists(root)) return [];
  let db: Database.Database;
  try { db = openDraftsStore(root); } catch (error) { failDraft(root, "read", error); }
  const items: Draft[] = [];
  try {
    const rows = db!.prepare("SELECT data FROM drafts ORDER BY rowid").all() as Array<{ data: string }>;
    for (const row of rows) { const draft = rowToDraft(row.data); if (draft) items.push(draft); }
  } catch (error) { failDraft(root, "read", error); }
  finally { db!.close(); }
  // The status, actor, to, channel, subject, body, createdAt, via, and id grades (see
  // assertDraftStatus, assertDraftActor,
  // assertDraftTo, assertDraftChannel,
  // assertDraftSubject, assertDraftBody, assertDraftCreatedAt, assertDraftVia, and assertDraftId) run after
  // the store touch closes, so a shape failure
  // ledgers no draft-failed line of its own.
  for (const draft of items) { assertDraftStatus(draft); assertDraftActor(draft); assertDraftTo(draft); assertDraftChannel(draft); assertDraftSubject(draft); assertDraftBody(draft); assertDraftCreatedAt(draft); assertDraftVia(draft); assertDraftId(draft); }
  return items;
}
function findDraftRow(root: string, id: string): Draft | null {
  if (!storeExists(root)) return null;
  const db = openDraftsStore(root);
  let found: Draft | null = null;
  try {
    const row = db.prepare("SELECT data FROM drafts WHERE id = ?").get(id) as { data: string } | undefined;
    found = row ? rowToDraft(row.data) : null;
  } finally { db.close(); }
  // The status, actor, to, channel, subject, body, createdAt, via, and id grades (see
  // assertDraftStatus, assertDraftActor,
  // assertDraftTo, assertDraftChannel,
  // assertDraftSubject, assertDraftBody, assertDraftCreatedAt, assertDraftVia, and assertDraftId) run after
  // the store touch closes, exactly as in listDrafts;
  // their error is tagged ledgered so the getDraft /
  // updateDraft failDraft wrappers rethrow it without
  // counting a store failure that never happened.
  if (found) {
    try { assertDraftStatus(found); assertDraftActor(found); assertDraftTo(found); assertDraftChannel(found); assertDraftSubject(found); assertDraftBody(found); assertDraftCreatedAt(found); assertDraftVia(found); assertDraftId(found); }
    catch (error) { tagDraftLedgered(error); throw error; }
  }
  return found;
}
// The store's update door (the contacts precedent): patch one draft by
// id through the store's own shape. The id and status are immutable - a
// draft stays a draft; there is still no send surface. Returns the
// updated draft, or null when no such draft exists - and a miss on an
// install with no store at all creates nothing.
export function updateDraft(root: string, id: string, patch: Partial<Draft>): Draft | null {
  if (!id || !storeExists(root)) return null;
  try {
    const current = findDraftRow(root, id);
    if (!current) return null;
    const next: Draft = { ...current, ...patch, id: current.id, status: "draft" };
    const db = openDraftsStore(root);
    try { db.prepare("UPDATE drafts SET data = ? WHERE id = ?").run(JSON.stringify(next), current.id); }
    finally { db.close(); }
    return next;
  } catch (error) { failDraft(root, "write", error); }
}
// The ONE source for the draft store's SHAPE rules, measured
// exactly as createDraft measures them (recipient trimmed,
// channel trimmed and lowercased against the five, subject
// trimmed, body trimmed). createDraft throws this text at
// write time; the proposal gate's validateDraftDetail throws
// the identical text at proposal time, so a draft detail that
// breaks a shape rule never becomes a card that can only fail
// on approval. The no-drafts contact fence is deliberately
// NOT here: a contact can be marked between proposal and
// approval, and that refusal stays an execution-time landing
// (drafts.test.ts pins it).
function foldDraftChannelName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
/** The ONE source for why a draft channel name cannot be
 *  used: the name is not one of the five channels in this
 *  module's CHANNELS registry, so a draft filed under it
 *  would land in no channel bucket the scorecard, the
 *  dashboard, or the owner ever reads. An absent channel
 *  reads no blocker (createDraft's "message" default), and
 *  an exact channel - measured trimmed and lowercased,
 *  exactly as draftShapeBlocker measures it - reads none
 *  either. Anything else is refused with the five channels
 *  named and, when exactly one channel matches the bad
 *  name folded for case and separators ("e-mail",
 *  "e mail" -> "email"), that channel named as the
 *  correction. draftShapeBlocker returns this text for its
 *  channel field, so the CLI `drafts create` door,
 *  createDraft at write time, and the ONE gate's
 *  validateDraftDetail at proposal time all refuse in the
 *  ONE source's words before anything is created or
 *  proposed. The "Invalid draft channel" prefix is kept:
 *  its readers match on it. CHANNELS itself and
 *  parseDraftSummary stay permissive by design - the
 *  scorecard's bucket parser reads stored ledger text raw
 *  and never refuses a person. */
export function draftChannelBlocker(channel: unknown): string | null {
  if (channel === undefined || channel === null) return null;
  const measured = typeof channel === "string" ? channel.trim().toLowerCase() : "";
  if (CHANNELS.includes(measured)) return null;
  const target = typeof channel === "string" ? foldDraftChannelName(channel) : "";
  const matches = target ? CHANNELS.filter(c => foldDraftChannelName(c) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Invalid draft channel \"" + String(channel) + "\". Channels: " + CHANNELS.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}
export function draftShapeBlocker(input: { to?: unknown; channel?: unknown; subject?: unknown; body?: unknown }): string | null {
  const to = typeof input.to === "string" ? input.to.trim() : "";
  if (!to || to.length > 120) return "Invalid draft recipient";
  const channelBlocker = draftChannelBlocker(input.channel);
  if (channelBlocker) return channelBlocker;
  if (input.subject !== undefined && input.subject !== null) {
    if (typeof input.subject !== "string" || input.subject.trim().length > 200) return "Invalid draft subject";
  }
  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (!body || body.length > 8000) return "Invalid draft body";
  return null;
}
function normalizeDraftProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
/** The ONE source for why a draft cannot be created for
 *  this actor profile: the name is not in the profile registry
 *  ("sam", the implicit core profile, plus every registered
 *  agent), so a draft bound to it would be accounted to no one -
 *  the record sits in the store under an actor that is no
 *  profile, its ledger line carries that same phantom actor,
 *  and no profile's surface ever accounts for it as its own
 *  work. The terminal creation door (CLI `drafts create
 *  --actor`) rides this source and refuses before creating
 *  anything. When exactly one valid profile matches the bad
 *  name folded for case and separators, the refusal names it
 *  ("Second Shift" -> "second-shift"). Null means the profile
 *  can be named. createDraft itself stays permissive by
 *  design: a profile removed after a draft names it leaves the
 *  record with its stored actor, and the ONE gate's approved
 *  draft execution names its actor by construction (the
 *  proposing chat's own profile) and is not gated here, so
 *  createDraft is NOT gated. The proposal gate's
 *  validateDraftDetail cannot gate this field either: the
 *  draft detail carries no actor. */
export function draftProfileBlocker(root: string, profile: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(profile)) return null;
  const target = normalizeDraftProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeDraftProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in draft detail. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}
export function createDraft(root: string, input: { actor: string; to: string; channel?: string; subject?: string | null; body: string; via?: "cli" | "proposal" }): Draft {
  const to = (input.to ?? "").trim();
  const channel = (input.channel ?? "message").trim().toLowerCase();
  const subject = (input.subject ?? null)?.trim() || null;
  const body = (input.body ?? "").trim();
  const shapeBlocker = draftShapeBlocker(input);
  if (shapeBlocker) throw new Error(shapeBlocker);
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(input.actor) && input.actor !== "sam") throw new Error("Invalid actor");
  const blocked = draftBlockedFor(root, to);
  if (blocked) throw new Error("Contact " + blocked.display + " is marked no-drafts by the owner");
  const draft: Draft = {
    id: randomUUID(), actor: input.actor, to, channel, subject, body,
    status: "draft", createdAt: new Date().toISOString(), via: input.via ?? "cli",
  };
  let db: Database.Database;
  try { db = openDraftsStore(root); } catch (error) { failDraft(root, "write", error); }
  try { db!.prepare("INSERT INTO drafts (id, data) VALUES (?, ?)").run(draft.id, JSON.stringify(draft)); }
  catch (error) { failDraft(root, "write", error); }
  finally { db!.close(); }
  recordActivity(root, input.actor, "draft", draftCreatedLedgerSummary(channel, to, subject));
  return draft;
}
export function getDraft(root: string, id: string): Draft | null {
  try { return findDraftRow(root, id); }
  catch (error) { failDraft(root, "read", error); }
}
function normalizeDraftId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function describeDraft(draft: Draft): string {
  return draft.id + " (channel " + draft.channel + ", actor " + draft.actor + ", created " + draft.createdAt + ")";
}

/** The draft gate for the drafts doors (refusal-class
 *  census, 2026-11-28 remove; 2026-11-29 show): every other
 *  registry's door reads its registry through a
 *  fold-corrected ONE source before acting, but CLI
 *  `drafts remove <id>` rode removeDraft alone, so an
 *  unknown id - or a real id typed folded (upper-case, or
 *  without its hyphens, the two ways a UUID gets copied
 *  out of a listing) - silently returned {removed:false},
 *  naming nothing, at the door that discards a draft; and
 *  CLI `drafts show <id>` rode getDraft raw, so the same
 *  wrong ids printed a bare null and exited 0, at the door
 *  the owner uses to read back one draft before copying
 *  it out and sending it with their own hand. Drafts
 *  carry no human name: the id IS the key, so the registry
 *  these doors name is the drafts themselves, each
 *  described ONLY by the facts that are not the owner's
 *  outbound words (its id, channel, actor, and created
 *  stamp) - a draft's recipient, subject, and body never
 *  enter a refusal, the same discipline the failure and
 *  scorecard seams keep. draftRegistryBlocker is the ONE
 *  source over the drafts registry for both doors, so
 *  they can never drift (an exact id reads no blocker;
 *  anything else refuses with the value echoed, the
 *  drafts named as the registry, and a fold correction
 *  when exactly one draft id matches folded for case and
 *  separators via normalizeDraftId); draftRemoveBlocker
 *  and draftShowBlocker are its per-door names, findDraft
 *  and findDraftForShow resolve an exact id or throw
 *  their door's blocker, and the CLI doors resolve
 *  through them before anything is removed or read back.
 *  removeDraft keeps its boolean contract and getDraft
 *  its null contract for internal callers - the store
 *  seam stays permissive by design. */
function draftRegistryBlocker(root: string, id: string): string | null {
  const items = listDrafts(root);
  if (items.some(d => d.id === id)) return null;
  const registry = items.length ? items.map(describeDraft).join(", ") : "none registered";
  const target = normalizeDraftId(id ?? "");
  const matches = target ? items.filter(d => normalizeDraftId(d.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Draft not found: \"" + id + "\". Drafts: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}

export function draftRemoveBlocker(root: string, id: string): string | null {
  return draftRegistryBlocker(root, id);
}

export function findDraft(root: string, id: string): Draft {
  const blocker = draftRemoveBlocker(root, id);
  if (blocker) throw new Error(blocker);
  const found = listDrafts(root).find(d => d.id === id);
  if (!found) throw new Error(draftRemoveBlocker(root, id) ?? "Draft not found: \"" + id + "\"");
  return found;
}

export function draftShowBlocker(root: string, id: string): string | null {
  return draftRegistryBlocker(root, id);
}

export function findDraftForShow(root: string, id: string): Draft {
  const blocker = draftShowBlocker(root, id);
  if (blocker) throw new Error(blocker);
  const found = listDrafts(root).find(d => d.id === id);
  if (!found) throw new Error(draftShowBlocker(root, id) ?? "Draft not found: \"" + id + "\"");
  return found;
}

export function removeDraft(root: string, id: string): boolean {
  if (!id || !storeExists(root)) return false;
  let db: Database.Database;
  try { db = openDraftsStore(root); } catch (error) { failDraft(root, "write", error); }
  let removed = false;
  try {
    const result = db!.prepare("DELETE FROM drafts WHERE id = ?").run(id);
    removed = result.changes > 0;
  } catch (error) { failDraft(root, "write", error); }
  finally { db!.close(); }
  if (!removed) return false;
  recordActivity(root, "owner", "draft", draftDiscardedLedgerSummary(id));
  return true;
}
// The ONE writer for the draft-created activity line, so the
// scorecard's parser below can never drift from the seam it
// counts. Its shape is byte-identical to what createDraft
// wrote inline before this writer existed.
export function draftCreatedLedgerSummary(channel: string, to: string, subject: string | null): string {
  return "Drafted " + channel + " to " + to + (subject ? ": " + subject : "");
}
// The ONE writer for the draft-discarded activity line, on
// the same terms: byte-identical to what removeDraft wrote
// inline (the id's first 8 chars, never the full id).
export function draftDiscardedLedgerSummary(id: string): string {
  return "Discarded draft " + id.slice(0, 8);
}
// The draft scorecard (2026-11-20, the measured-proof
// series): every draft SAM creates or the owner discards has
// ledgered as a "draft" line since P12 landed, but the class
// was never folded - drafts are where SAM's outbound power
// stops (there is no send surface), so the ledger is the
// only aggregate record of how much drafting happens on the
// owner's behalf and how much of it is thrown away, and in
// aggregate it was invisible. Creating and discarding drafts
// is the normal owner workflow, not an alarm, so the verdict
// is attention only when a line is unparseable, else clear.
// This text folds the class to counts only, on ONE line: the
// created and discarded counts, the created counts per fixed
// channel bucket (this module's own CHANNELS enum, in enum
// order, nonzero only), and the total. No stamp, no actor,
// no recipient, no subject, no draft id, and no verbatim
// summary enters the text - the summary carries the
// recipient and the subject, which a fold must never print.
// A pure read: it creates nothing, spends no model call,
// drafts nothing, and discards nothing - the draft seams
// themselves are untouched.
export function parseDraftSummary(summary: string): { action: "created"; channel: string } | { action: "discarded" } | null {
  const created = /^Drafted ([a-z]+) to ([\s\S]+)$/.exec(summary);
  if (created) {
    if (!CHANNELS.includes(created[1] ?? "")) return null;
    if (!(created[2] ?? "").trim()) return null;
    return { action: "created", channel: created[1] as string };
  }
  if (/^Discarded draft \S{8}$/.test(summary)) return { action: "discarded" };
  return null;
}
export function draftScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "draft" });
  let created = 0;
  let discarded = 0;
  let unparseable = 0;
  const byChannel = new Map<string, number>();
  for (const line of lines) {
    const parsed = parseDraftSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    if (parsed.action === "created") {
      created += 1;
      byChannel.set(parsed.channel, (byChannel.get(parsed.channel) ?? 0) + 1);
    } else discarded += 1;
  }
  const channels = CHANNELS.filter(c => (byChannel.get(c) ?? 0) > 0).map(c => c + " " + String(byChannel.get(c)));
  const parts: string[] = [];
  parts.push("Drafts: " + (unparseable > 0 ? "attention" : "clear"));
  parts.push(String(created) + " created");
  parts.push(String(discarded) + " discarded");
  parts.push("channels " + (channels.length ? channels.join(" / ") : "none"));
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}
