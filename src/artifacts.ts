import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { readActivity, recordActivity } from "./activity.js";
import type { RunSource, SourceKind } from "./source-citations.js";
import { errorReason } from "./error-reason.js";
import { ChatStore } from "./chats.js";

/**
 * Artifacts: durable deliverables Sam hands the owner.
 *
 * An artifact is not a chat message and not a loose workspace file.
 * It is a named, profile-owned record with a stable dashboard path,
 * a current version, and an append-only version history. Updating an
 * artifact creates the next version of the SAME record, so a link the
 * owner already has keeps opening the current deliverable while every
 * earlier version remains listable and readable.
 *
 * The store is SQLite at .sam/artifacts.db through openDatabase (the
 * F1 discipline, like every other store). Artifact content is data:
 * it is rendered or sandboxed for reading, never interpreted as an
 * instruction to SAM, and this module contains no path by which an
 * artifact can call a SAM tool or leave the owner's installation.
 */

export const ARTIFACT_KINDS = ["html", "markdown"] as const;
export type ArtifactKind = typeof ARTIFACT_KINDS[number];

/** The named per-version content cap. One megabyte is generous for a
 *  self-contained page or a document, and small enough that a runaway
 *  generation cannot fill the store one artifact at a time. The cap
 *  is measured in UTF-8 bytes and its refusal names it. */
export const ARTIFACT_CONTENT_MAX_BYTES = 1_000_000;
export const ARTIFACT_TITLE_MAX_CHARS = 160;
export const ARTIFACT_PROFILE_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

/** The CSP served with raw artifact content. Scripts may run for
 *  interactivity, but the content gets no network at all
 *  (connect-src 'none' covers fetch, XHR, WebSocket, and beacons),
 *  no forms, no base-URL games, and no framing except by SAM's own
 *  reading shell. Inline data/media are allowed because a static
 *  page's assets have to live somewhere. */
export const ARTIFACT_CONTENT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
/** The sandbox attribute on the reading shell's frame: scripts run,
 *  but with an opaque origin - no same-origin privileges, no access
 *  to the dashboard's token-bearing API, no forms, popups, downloads,
 *  or top navigation. */
export const ARTIFACT_FRAME_SANDBOX = "allow-scripts";

export interface ArtifactProvenance {
  profile: string;
  chatId: string | null;
  jobId: string | null;
  sources: RunSource[];
}

export interface Artifact {
  id: string;
  title: string;
  kind: ArtifactKind;
  profile: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: ArtifactProvenance;
  content: string;
}

export interface ArtifactSummary {
  id: string;
  title: string;
  kind: ArtifactKind;
  profile: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: ArtifactProvenance;
  contentBytes: number;
  path: string;
}

export interface ArtifactVersion {
  version: number;
  title: string;
  content: string;
  createdAt: string;
  createdBy: ArtifactProvenance;
}

export interface ArtifactVersionSummary {
  version: number;
  title: string;
  createdAt: string;
  createdBy: ArtifactProvenance;
  contentBytes: number;
}

export function artifactPath(id: string): string {
  return "/artifact/" + id;
}

function artifactsDbFile(root: string): string {
  return join(resolve(root), ".sam", "artifacts.db");
}

function storeExists(root: string): boolean {
  return existsSync(artifactsDbFile(root));
}

function openArtifactsStore(root: string): Database.Database {
  const dir = join(resolve(root), ".sam");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("Unsafe SAM state directory");
  const db = openDatabase(artifactsDbFile(root));
  db.exec(`CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      profile TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      current_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      created_by_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS artifact_versions (
      artifact_id TEXT NOT NULL REFERENCES artifacts(id),
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by_json TEXT NOT NULL,
      PRIMARY KEY (artifact_id, version)
    );
    CREATE INDEX IF NOT EXISTS artifacts_by_profile ON artifacts(profile, updated_at DESC);`);
  return db;
}

// Failure visibility (the record-honesty family): a dead artifact
// store ledgers ONE artifact-failed line (phase + verbatim reason,
// never any artifact content) and the failure rethrows - a failed
// read never folds to a false empty library, and a failed write
// never reports success. The tag keeps one touch to one line when
// a caller wraps an already-ledgered failure.
export function artifactFailureSummary(phase: string, reason: string): string {
  const clean = String(reason ?? "").replace(/\s+/g, " ").trim() || "unknown error";
  return ("Artifact " + phase + " failed: " + clean).slice(0, 300);
}

/**
 * The reason a artifact-failed line carries (census sprint
 * 2026-11-17): recordArtifactFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function artifactFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordArtifactFailure(root: string, actor: string, phase: string, error: unknown): void {
  const reason = artifactFailureReason(error);
  recordActivity(root, actor, "artifact-failed", artifactFailureSummary(phase, reason));
}

function tagLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { artifactLedgered?: boolean }).artifactLedgered = true;
  }
}

function isLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { artifactLedgered?: boolean }).artifactLedgered === true;
}

const ARTIFACT_STORE_VALIDATION = [/^Artifact id is not a valid artifact id$/, /^Artifact profile is not a valid artifact profile$/, /^Artifact title is not a valid artifact title$/, /^Artifact version is not a valid artifact version$/, /^Artifact createdAt is not a valid timestamp$/, /^Artifact updatedAt is not a valid timestamp$/, /^Artifact content is not valid artifact content$/, /^Artifact provenance is not valid artifact provenance$/];

function isArtifactValidation(error: unknown): boolean {
  return error instanceof Error && ARTIFACT_STORE_VALIDATION.some(re => re.test(error.message));
}

function failArtifact(root: string, actor: string, phase: string, error: unknown): never {
  if (!isArtifactValidation(error)) {
    if (!isLedgered(error)) recordArtifactFailure(root, actor, phase, error);
    tagLedgered(error);
  }
  throw error;
}

const SOURCE_KINDS: SourceKind[] = ["file", "skill", "command", "web", "connector", "memory", "doc"];

function cleanSources(raw: unknown): RunSource[] {
  if (!Array.isArray(raw)) return [];
  const out: RunSource[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const s = item as Partial<RunSource>;
    if (typeof s.n !== "number" || !Number.isInteger(s.n) || s.n < 1) continue;
    if (typeof s.descriptor !== "string" || !s.descriptor.trim()) continue;
    out.push({
      n: s.n,
      kind: SOURCE_KINDS.includes(s.kind as SourceKind) ? s.kind as SourceKind : "doc",
      descriptor: s.descriptor.replace(/\s+/g, " ").trim().slice(0, 180),
    });
  }
  return out;
}

function provenance(input: { profile: string; chatId?: string | null; jobId?: string | null; sources?: unknown }): ArtifactProvenance {
  return {
    profile: input.profile,
    chatId: typeof input.chatId === "string" && input.chatId ? input.chatId : null,
    jobId: typeof input.jobId === "string" && input.jobId ? input.jobId : null,
    sources: cleanSources(input.sources),
  };
}

function parseProvenance(json: string, fallbackProfile: string): ArtifactProvenance {
  try {
    const value: unknown = JSON.parse(json);
    if (value && typeof value === "object") {
      const p = value as Partial<ArtifactProvenance>;
      return provenance({
        profile: typeof p.profile === "string" ? p.profile : fallbackProfile,
        chatId: typeof p.chatId === "string" ? p.chatId : null,
        jobId: typeof p.jobId === "string" ? p.jobId : null,
        sources: p.sources,
      });
    }
  } catch { /* a torn provenance reads as the row's own profile with no sources */ }
  return provenance({ profile: fallbackProfile });
}

function validateProfile(profile: string): string {
  if (profile !== "sam" && !ARTIFACT_PROFILE_PATTERN.test(profile ?? "")) throw new Error("Invalid artifact profile");
  return profile;
}

function normalizeArtifactProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The ONE source for why an artifact cannot be created or
 *  updated for this profile: the name is not in the profile
 *  registry ("sam", the implicit core profile, plus every
 *  registered agent), so an artifact bound to it would be
 *  owned by no one - the record sits in the store under a
 *  profile that is no profile, its ledger line carries that
 *  same phantom profile, and no profile's surface ever lists
 *  it as its own work (an update under a phantom profile dies
 *  misleadingly on the ownership check instead). The creation
 *  doors (CLI `artifacts create --profile` and
 *  `artifacts update --profile`, and the dashboard artifacts
 *  API) ride this source and refuse before creating or
 *  versioning anything. When exactly one valid profile matches
 *  the bad name folded for case and separators, the refusal
 *  names it ("Second Shift" -> "second-shift"). Null means the
 *  profile can be named. createArtifact / updateArtifact
 *  themselves stay permissive by design: a profile removed
 *  after an artifact names it leaves the record with its
 *  stored profile, and callers that name a profile by
 *  construction (the chat tool's actor) are not gated here, so
 *  the store functions are NOT gated. */
function artifactProfileNames(root: string): string[] {
  const db = new ChatStore(root);
  try { return ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
}

/** The shared shape of every artifact door's profile
 *  refusal over the ONE profile registry: the value
 *  echoed, the registry named, and a fold correction
 *  when exactly one valid profile matches the bad name
 *  folded for case and separators. Each door's blocker
 *  names its own surface in the refusal; the registry
 *  and the correction are the same for all of them.
 *  Null means the profile can be named. */
function artifactProfileRefusal(root: string, profile: string, where: string): string | null {
  const names = artifactProfileNames(root);
  if (names.includes(profile)) return null;
  const target = normalizeArtifactProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeArtifactProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in " + where + ". Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

export function artifactProfileBlocker(root: string, profile: string): string | null {
  return artifactProfileRefusal(root, profile, "artifact detail");
}

/** The ONE source for why an artifacts list cannot be read
 *  for this profile: the name is not in the profile registry
 *  (the same registry artifactProfileBlocker reads - "sam",
 *  the implicit core profile, plus every registered agent),
 *  so no artifact was ever stored under it, yet the raw
 *  filter's honest answers were an EMPTY list for a
 *  shape-valid phantom (byte-identical to a registered
 *  profile that genuinely owns no artifacts) and the
 *  shape-only "Invalid artifact profile" for a folded name -
 *  two different bad answers at one door, neither able to
 *  tell a phantom from a true empty at the door the owner
 *  uses to audit what durable deliverables a profile owns
 *  (live proof 2026-11-30: the live store holds 2 artifacts,
 *  both under sam; --profile nosuchprofile printed [] exit
 *  0, exactly like the registered second-shift, while SAM
 *  and "Second Shift" died on the bare shape error). The
 *  store's writer set IS the profile registry alone: every
 *  creation door (CLI create/update, the dashboard artifacts
 *  API) rides artifactProfileBlocker, the chat tool names
 *  its actor (a registered profile) by construction, and
 *  profiles are never deleted (no agent-removal path
 *  exists), so no stored profile can be phantomed out by
 *  this gate. When exactly one valid profile matches the
 *  bad name folded for case and separators, the refusal
 *  names it. Null means the profile can be named.
 *  listArtifacts itself keeps its permissive contract for
 *  internal callers (the dashboard list route, the
 *  own-tools list, and the status counts name their profile
 *  by construction, or not at all) - it is NOT gated here. */
export function artifactListBlocker(root: string, profile: string): string | null {
  return artifactProfileRefusal(root, profile, "artifacts list filter");
}

/** The CLI artifacts list door's gated read: the door's
 *  --profile (which always carries a value - the CLI
 *  default is "sam") resolves through artifactListBlocker
 *  FIRST and only a resolved name is read, so its empty
 *  list then truly means that profile owns no artifacts.
 *  The resolution runs BEFORE listArtifacts on purpose: a
 *  refused list reads no artifact and creates no artifacts
 *  store. */
export function findArtifactsForList(root: string, profile: string): ArtifactSummary[] {
  const blocker = artifactListBlocker(root, profile);
  if (blocker) throw new Error(blocker);
  return listArtifacts(root, profile);
}

function validateTitle(title: string): string {
  const clean = (title ?? "").trim();
  if (!clean || clean.length > ARTIFACT_TITLE_MAX_CHARS) throw new Error("Artifact title must be 1 to " + String(ARTIFACT_TITLE_MAX_CHARS) + " characters");
  return clean;
}

function foldArtifactKindName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** The ONE source for why an artifact kind name cannot be
 *  used: the name is not one of the two kinds in this
 *  module's ARTIFACT_KINDS registry, so the record would be
 *  stored under a kind no reading surface knows how to
 *  render. An exact kind reads no blocker. Anything else is
 *  refused with the two kinds named as the registry and,
 *  when exactly one kind matches the bad name folded for
 *  case and separators ("HTML" -> "html"; "MarkDown",
 *  "mark-down", "mark down" -> "markdown"), that kind named
 *  as the correction. validateKind throws this text, and
 *  validateKind is the seam every creation route rides
 *  (the CLI `artifacts create --kind` door, the dashboard
 *  artifacts API, and the chat artifact tool all reach
 *  createArtifact), so every route refuses in the ONE
 *  source's words before anything is created. The
 *  "Invalid artifact kind" prefix is kept: its readers
 *  match on it. Stored-kind readers stay permissive by
 *  design - rowToArtifact casts the stored kind, so a kind
 *  removed after an artifact names it leaves the record
 *  readable. */
export function artifactKindBlocker(kind: unknown): string | null {
  if (typeof kind === "string" && ARTIFACT_KINDS.includes(kind as ArtifactKind)) return null;
  const target = typeof kind === "string" ? foldArtifactKindName(kind) : "";
  const matches = target ? ARTIFACT_KINDS.filter(k => foldArtifactKindName(k) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Invalid artifact kind \"" + String(kind) + "\". Kinds: " + ARTIFACT_KINDS.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

function validateKind(kind: string): ArtifactKind {
  const blocker = artifactKindBlocker(kind);
  if (blocker) throw new Error(blocker);
  return kind as ArtifactKind;
}

export function artifactContentBytes(content: string): number {
  return Buffer.byteLength(content ?? "", "utf8");
}

function validateContent(content: string): string {
  if (typeof content !== "string" || !content.trim()) throw new Error("Artifact content must not be empty");
  const bytes = artifactContentBytes(content);
  if (bytes > ARTIFACT_CONTENT_MAX_BYTES) {
    throw new Error("Artifact content is " + String(bytes) + " bytes, over the per-artifact cap of " + String(ARTIFACT_CONTENT_MAX_BYTES) + " bytes (ARTIFACT_CONTENT_MAX_BYTES); refusing to store it");
  }
  return content;
}

interface ArtifactRow {
  id: string; profile: string; title: string; kind: string; current_version: number;
  created_at: string; updated_at: string; created_by_json: string;
  content: string; version_created_at: string; version_created_by_json: string;
}

// Id shape grading (gap found 2026-12-10, hourly run
// 04:04 EST): rowToArtifact cast each stored row's id
// straight to string, so a stored id rode the fold
// ungraded while id IS the artifact's key - artifactPath
// builds the owner's stable dashboard path from it,
// getArtifact and the versions doors address by it,
// updateArtifact versions the record it names, and the
// registry gates fold ids for their corrections. Proven
// against the built dist beside one clean record: records
// stored with id "", " ", " padded", or "padded " (the
// versions row re-keyed with the head, the hand-edit
// shape) all read back raw through listArtifacts() and
// getArtifact() unnamed, and updateArtifact against the
// poisoned id succeeded and bumped its version. The
// readers now grade every head record through
// assertArtifactId: rowToArtifact (listArtifacts,
// getArtifact, and updateArtifact's prior read) and
// getArtifactVersion's own head fold. A stored id that
// is not a string that is its own trim and at least one
// character dies on this named plain Error (the shape
// only, never the value - an artifact's id never enters
// an error), and the grade rides this store's validation
// exemption (ARTIFACT_STORE_VALIDATION above): a shape
// failure is not a store failure and ledgers no
// artifact-failed line. createArtifact, the only
// creation writer, stamps a randomUUID and
// updateArtifact never changes an id, so the writers'
// only stored shape is a usable key; the grade follows
// the drafts / background / channels UUID-id precedent
// (the key's usable shape, not a strict UUID ruling, so
// a well-formed non-UUID key from a pre-grade record
// still reads back exactly). The stored kind stays
// permissive by its recorded design and is not graded
// in this series.
export function assertArtifactId(artifact: Artifact): void {
  const id = (artifact as { id?: unknown }).id;
  if (typeof id !== "string" || id !== id.trim() || id.length < 1) throw new Error("Artifact id is not a valid artifact id");
}

// Profile shape grading (gap found 2026-12-10, hourly
// run 05:04 EST): rowToArtifact cast each stored row's
// profile straight to string, so a stored profile rode
// the fold ungraded while profile IS the artifact's
// owner - listArtifacts filters and groups by it,
// getArtifact and the versions doors scope by it,
// updateArtifact's ownership check compares against it,
// the dashboard status counts and the reading shell name
// it, and parseProvenance falls back to it for a torn
// provenance. Proven against the built dist beside one
// clean record: records stored with profile "", " ",
// "SAM", "Sam", "1abc", "-abc", "a b", " padded",
// "padded ", or a 65-character name all read back raw
// through listArtifacts() (unfiltered), getArtifact(),
// and getArtifactVersion() unnamed. The readers now
// grade every head record through assertArtifactProfile:
// rowToArtifact (listArtifacts, getArtifact, and
// updateArtifact's prior read), getArtifactVersion's own
// head fold, and listArtifactVersions' head read (whose
// provenance fallback rides the head profile). A stored
// profile that is not a string equal to "sam" or
// matching ARTIFACT_PROFILE_PATTERN dies on this named
// plain Error (the shape only, never the value - an
// artifact's profile never enters an error from this
// grade), and the grade rides this store's validation
// exemption (ARTIFACT_STORE_VALIDATION above): a shape
// failure is not a store failure and ledgers no
// artifact-failed line. createArtifact and
// updateArtifact, the only writers, both pass the
// profile through validateProfile, so the writers' only
// stored shape is "sam" or the pattern; the grade
// mirrors validateProfile exactly. The grade is SHAPE
// only, never registry membership: the recorded
// permissive design stands, so a profile removed after
// an artifact names it leaves the record readable under
// its stored, well-shaped profile. The stored kind stays
// permissive by its recorded design and is not graded
// in this series.
export function assertArtifactProfile(artifact: Pick<Artifact, "profile">): void {
  const profile = (artifact as { profile?: unknown }).profile;
  if (typeof profile !== "string" || (profile !== "sam" && !ARTIFACT_PROFILE_PATTERN.test(profile))) throw new Error("Artifact profile is not a valid artifact profile");
}

// Title shape grading (gap found 2026-12-10, hourly
// run 06:04 EST): rowToArtifact cast each stored row's
// title straight to string, so a stored title rode the
// fold ungraded while title IS the artifact's name -
// the reading shell's header and page title render it,
// the dashboard library lists by it, the created /
// updated ledger summaries quote it, and updateArtifact
// carries the stored head title forward into the next
// version when no new title is given. Proven against
// the built dist beside one clean record: records
// stored with head title "", " ", " padded", "padded ",
// or a 161-character title all read back raw through
// listArtifacts() and getArtifact() unnamed, and
// updateArtifact against the empty-title record
// succeeded and carried the poisoned "" into version 2;
// separately, version rows stored with title "", " ",
// " padded", or 161 characters read back raw through
// getArtifactVersion() and listArtifactVersions() while
// the head read stayed clean. The readers now grade
// every title through assertArtifactTitle: rowToArtifact
// (listArtifacts, getArtifact, and updateArtifact's
// prior read), getArtifactVersion's own fold (whose
// title is the version row's), and listArtifactVersions'
// row fold. A stored title that is not a string that is
// its own trim with length 1 to ARTIFACT_TITLE_MAX_CHARS
// dies on this named plain Error (the shape only, never
// the value - a title is owner content and never enters
// an error), and the grade rides this store's validation
// exemption (ARTIFACT_STORE_VALIDATION above): a shape
// failure is not a store failure and ledgers no
// artifact-failed line. createArtifact and
// updateArtifact, the only writers, pass every title -
// head and version row alike - through validateTitle,
// so the writers' only stored shape is the trimmed
// 1-to-160 title; the grade mirrors validateTitle
// exactly. The stored kind stays permissive by its
// recorded design and is not graded in this series.
export function assertArtifactTitle(artifact: Pick<Artifact, "title">): void {
  const title = (artifact as { title?: unknown }).title;
  if (typeof title !== "string" || title !== title.trim() || title.length < 1 || title.length > ARTIFACT_TITLE_MAX_CHARS) throw new Error("Artifact title is not a valid artifact title");
}

// Version shape grading (gap found 2026-12-10, hourly
// run 07:04 EST): rowToArtifact cast each stored row's
// current_version straight to number, so a stored
// version rode the fold ungraded while version IS the
// artifact's revision counter - the reading shell and
// the dashboard name it, the registry gates describe
// artifacts by it, updateArtifact computes the next
// version as the stored version + 1, and the lifecycle
// ledger summaries stamp it. Proven against the built
// dist beside one clean record: records stored with
// head current_version and their version row both
// re-keyed to 0, -1, 1.5, "x", or 1e20 (the hand-edit
// shape - the current-version JOIN matches only when
// both copies move together) all read back raw through
// listArtifacts() and getArtifact() unnamed; version
// rows re-keyed alone to 0, -2, 2.5, or "x" read back
// raw through listArtifactVersions(); updateArtifact
// against the version-0 record succeeded and bumped it
// to 1; and getArtifactVersion returned version 1
// cleanly for a record whose head current_version was
// 0. The readers now grade every version through
// assertArtifactVersion: rowToArtifact (listArtifacts,
// getArtifact, and updateArtifact's prior read),
// getArtifactVersion's own fold (the returned version
// and the head's current_version beside its id and
// profile), and listArtifactVersions' row fold. A
// stored version that is not a safe integer >= 1 dies
// on this named plain Error (the shape only, never the
// value), and the grade rides this store's validation
// exemption (ARTIFACT_STORE_VALIDATION above): a shape
// failure is not a store failure and ledgers no
// artifact-failed line. createArtifact and
// updateArtifact, the only writers, stamp version 1 and
// current.version + 1 to both stored copies (the head's
// current_version and the version row's version), so
// the writers' only stored shape is a safe integer
// >= 1; the grade mirrors the writers exactly (the
// authored-skill version precedent). The stored kind
// stays permissive by its recorded design and is not
// graded in this series.
export function assertArtifactVersion(artifact: Pick<Artifact, "version">): void {
  const version = (artifact as { version?: unknown }).version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw new Error("Artifact version is not a valid artifact version");
}

// CreatedAt shape grading (gap found 2026-12-10, hourly
// run 08:04 EST): rowToArtifact cast each stored row's
// created_at straight to string, so a stored createdAt
// rode the fold ungraded while createdAt IS the
// artifact's creation stamp - the dashboard library and
// the registry gates order and describe artifacts by
// it, the reading shell names when a deliverable was
// made, updateArtifact carries the stored head
// createdAt forward unchanged into every later
// version's record, and listArtifactVersions stamps
// each version's own creation from its row's
// created_at. Proven against the built dist beside one
// clean record: records stored with head created_at "",
// " ", "not-a-date", or "2026-13-40T99:99:99.999Z" all
// read back raw through listArtifacts() and
// getArtifact() unnamed; updateArtifact against the
// empty-createdAt record succeeded and carried the
// poisoned "" forward; separately, version rows stored
// with created_at "not-a-date" read back raw through
// listArtifactVersions() while the head read stayed
// clean. The readers now grade every createdAt through
// assertArtifactCreatedAt: rowToArtifact (listArtifacts,
// getArtifact, and updateArtifact's prior read),
// getArtifactVersion's own fold (whose createdAt is
// the head's), and listArtifactVersions' row fold
// (whose createdAt is the version row's). A stored
// createdAt that is not a string with a finite
// Date.parse dies on this named plain Error (the shape
// only, never the value), and the grade rides this
// store's validation exemption (ARTIFACT_STORE_VALIDATION
// above): a shape failure is not a store failure and
// ledgers no artifact-failed line. createArtifact, the
// creation writer, stamps the head's and the version
// row's created_at from one new Date().toISOString(),
// and updateArtifact stamps only the new version row's
// created_at and never rewrites the head's, so the
// writers' only stored shape is a parseable timestamp
// string; the grade mirrors the writers exactly (the
// bindings / drafts / background createdAt precedent).
// The stored kind stays permissive by its recorded
// design and is not graded in this series.
export function assertArtifactCreatedAt(artifact: Pick<Artifact, "createdAt">): void {
  const createdAt = (artifact as { createdAt?: unknown }).createdAt;
  if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) throw new Error("Artifact createdAt is not a valid timestamp");
}

// Artifact updatedAt grading (gap found 2026-12-10,
// hourly run 09:04 EST): rowToArtifact cast the stored
// updated_at straight to string, so updatedAt rode
// the fold ungraded while updatedAt IS the artifact's
// last-revision stamp: the dashboard library and
// listArtifacts order by it (ORDER BY a.updated_at
// DESC), the reading shell names when a deliverable
// was last revised, and getArtifactVersion serves
// each version's own revision moment as its updatedAt
// from the version row's created_at (the copy the
// 08:04 createdAt run explicitly left for this field,
// because that seam serves the column AS updatedAt).
// Proven against the built dist beside one clean
// record: records stored with head updated_at "",
// " ", "not-a-date", or "2026-13-40T99:99:99.999Z" all
// read back raw through listArtifacts() and
// getArtifact() unnamed; updateArtifact against the
// empty-updatedAt record succeeded (its prior read
// never graded the stamp it was about to replace);
// and a version row stored with created_at
// "not-a-date" read back raw through
// getArtifactVersion() as its updatedAt while the
// head reads stayed clean. The readers now grade
// every updatedAt through assertArtifactUpdatedAt:
// rowToArtifact (listArtifacts, getArtifact, and
// updateArtifact's prior read) and getArtifactVersion's
// own fold (whose updatedAt is the version row's
// created_at). A stored updatedAt that is not a
// string with a finite Date.parse dies on this named
// plain Error (the shape only, never the value), and
// the grade rides this store's validation exemption
// (ARTIFACT_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// artifact-failed line. createArtifact stamps the
// head's updated_at from the same new
// Date().toISOString() as its created_at, and
// updateArtifact stamps the head's updated_at and
// the new version row's created_at from one now, so
// the writers' only stored shape is a parseable
// timestamp string; the grade mirrors the writers
// exactly (the createdAt precedent in this series).
// listArtifactVersions serves no updatedAt (its rows
// carry createdAt only, graded at 08:04), so it takes
// no new grade here. The stored kind stays permissive
// by its recorded design and is not graded in this
// series.
export function assertArtifactUpdatedAt(artifact: Pick<Artifact, "updatedAt">): void {
  const updatedAt = (artifact as { updatedAt?: unknown }).updatedAt;
  if (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) throw new Error("Artifact updatedAt is not a valid timestamp");
}

// Content shape grading (gap found 2026-12-10, hourly
// run 10:04 EST): rowToArtifact cast the stored
// version-row content straight to string, so content
// rode the fold ungraded while content IS the artifact
// itself - the reading shell renders it, the content
// path serves it raw, listArtifacts' summaries and
// listArtifactVersions' rows carry its byte count, and
// updateArtifact's prior read serves the record whose
// content it is about to supersede. Proven against the
// built dist beside one clean record: version rows
// stored with content "", " ", or a 1,000,001-byte
// string all read back raw through getArtifact() and
// getArtifactVersion() unnamed, listArtifactVersions()
// served byte counts derived from the poisoned
// content, and updateArtifact against the
// empty-content record succeeded. The readers now
// grade every content through assertArtifactContent:
// rowToArtifact (listArtifacts, getArtifact, and
// updateArtifact's prior read), getArtifactVersion's
// own fold (whose content is its version row's), and
// listArtifactVersions' row fold (whose contentBytes
// is derived from its row's content). A stored content
// that is not a string, non-empty after trim, at most
// ARTIFACT_CONTENT_MAX_BYTES bytes dies on this named
// plain Error (the shape only, never the stored
// content itself - content is the owner's deliverable
// and never enters an error from this grade), and the
// grade rides this store's validation exemption
// (ARTIFACT_STORE_VALIDATION above): a shape failure
// is not a store failure and ledgers no
// artifact-failed line. createArtifact and
// updateArtifact, the only writers, both pass content
// through validateContent, so the writers' only
// stored shape is the non-empty, in-cap string; the
// grade mirrors validateContent exactly. The stored
// kind stays permissive by its recorded design and is
// not graded in this series.
export function assertArtifactContent(artifact: Pick<Artifact, "content">): void {
  const content = (artifact as { content?: unknown }).content;
  if (typeof content !== "string" || !content.trim() || artifactContentBytes(content) > ARTIFACT_CONTENT_MAX_BYTES) throw new Error("Artifact content is not valid artifact content");
}

// Provenance shape grading (gap found 2026-12-10,
// hourly run 11:04 EST): parseProvenance served the
// stored version-row created_by_json's profile
// unchecked when it was a string, so provenance rode
// the fold ungraded while provenance IS the artifact's
// attribution - the reading shell names the creating
// profile, chat, and job from it, artifactsForChat
// matches turns to deliverables by its chatId, and the
// dashboard library groups work by the profile it
// claims. Census of the seams: createArtifact and
// updateArtifact both store
// JSON.stringify(provenance(...)) - the validated
// profile, chatId / jobId normalized to a non-empty
// string or null, sources through cleanSources - into
// the head row and the version row alike, but only the
// VERSION row's copy is ever served (rowToArtifact,
// getArtifactVersion, and listArtifactVersions all read
// the version row; the head's created_by_json is stored
// and no seam serves it). parseProvenance re-normalizes
// chatId, jobId, and sources through provenance() /
// cleanSources on every serve, and a torn JSON or a
// non-string profile falls back to the row's own
// profile (graded since 05:04) - so the stored profile
// string was the ONE component that rode unchecked.
// Proven against the built dist beside one clean
// record: version rows stored with provenance profile
// "", "SAM", " padded", or a 65-character name all read
// back raw through listArtifacts(), getArtifact(),
// getArtifactVersion(), and listArtifactVersions()
// unnamed, and updateArtifact against the "SAM" record
// succeeded; torn JSON and a numeric profile read back
// as the row's own profile, the recorded fallback
// behaving as designed. The readers now grade every
// served createdBy through assertArtifactProvenance:
// rowToArtifact (listArtifacts, getArtifact, and
// updateArtifact's prior read), getArtifactVersion's
// own fold, and listArtifactVersions' row fold. A
// served provenance that is not the writers' only shape
// (profile "sam" or matching ARTIFACT_PROFILE_PATTERN,
// chatId / jobId null or a non-empty string, sources an
// array of at most 20 entries each with an integer
// n >= 1, a known kind, and a descriptor of 1 to 180
// characters) dies on this named plain Error (the shape
// only, never the stored provenance itself - provenance
// names the owner's chats, jobs, and sources and never
// enters an error from this grade), and the grade rides
// this store's validation exemption
// (ARTIFACT_STORE_VALIDATION above): a shape failure is
// not a store failure and ledgers no artifact-failed
// line. The torn-JSON fallback stays exactly as
// designed: it serves the row's own graded profile,
// never a stored string, so it passes this grade by
// construction. The grade is SHAPE only, never registry
// membership: a well-shaped unregistered profile in a
// provenance still reads back exactly, per the store's
// recorded permissive design. This is the artifacts
// registry grading series' eighth and last field, after
// id, profile, title, version, createdAt, updatedAt, and
// content; the stored kind stays permissive by its
// recorded design and is not graded in this series, so
// the series closes here.
export function assertArtifactProvenance(artifact: Pick<Artifact, "createdBy">): void {
  const by = (artifact as { createdBy?: unknown }).createdBy;
  if (!by || typeof by !== "object") throw new Error("Artifact provenance is not valid artifact provenance");
  const p = by as { profile?: unknown; chatId?: unknown; jobId?: unknown; sources?: unknown };
  if (typeof p.profile !== "string" || (p.profile !== "sam" && !ARTIFACT_PROFILE_PATTERN.test(p.profile))) throw new Error("Artifact provenance is not valid artifact provenance");
  if (p.chatId !== null && (typeof p.chatId !== "string" || !p.chatId)) throw new Error("Artifact provenance is not valid artifact provenance");
  if (p.jobId !== null && (typeof p.jobId !== "string" || !p.jobId)) throw new Error("Artifact provenance is not valid artifact provenance");
  if (!Array.isArray(p.sources) || p.sources.length > 20) throw new Error("Artifact provenance is not valid artifact provenance");
  for (const s of p.sources) {
    if (!s || typeof s !== "object") throw new Error("Artifact provenance is not valid artifact provenance");
    const src = s as { n?: unknown; kind?: unknown; descriptor?: unknown };
    if (typeof src.n !== "number" || !Number.isInteger(src.n) || src.n < 1) throw new Error("Artifact provenance is not valid artifact provenance");
    if (!SOURCE_KINDS.includes(src.kind as SourceKind)) throw new Error("Artifact provenance is not valid artifact provenance");
    if (typeof src.descriptor !== "string" || !src.descriptor || src.descriptor.length > 180) throw new Error("Artifact provenance is not valid artifact provenance");
  }
}

function rowToArtifact(row: ArtifactRow): Artifact {
  const artifact: Artifact = {
    id: row.id,
    title: row.title,
    kind: row.kind as ArtifactKind,
    profile: row.profile,
    version: row.current_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: parseProvenance(row.version_created_by_json, row.profile),
    content: row.content,
  };
  assertArtifactId(artifact);
  assertArtifactProfile(artifact);
  assertArtifactTitle(artifact);
  assertArtifactVersion(artifact);
  assertArtifactCreatedAt(artifact);
  assertArtifactUpdatedAt(artifact);
  assertArtifactContent(artifact);
  assertArtifactProvenance(artifact);
  return artifact;
}

function summaryOf(artifact: Artifact): ArtifactSummary {
  return {
    id: artifact.id, title: artifact.title, kind: artifact.kind, profile: artifact.profile,
    version: artifact.version, createdAt: artifact.createdAt, updatedAt: artifact.updatedAt,
    createdBy: artifact.createdBy, contentBytes: artifactContentBytes(artifact.content),
    path: artifactPath(artifact.id),
  };
}

const CURRENT_SELECT = `SELECT a.id, a.profile, a.title, a.kind, a.current_version, a.created_at, a.updated_at,
  a.created_by_json, v.content, v.created_at AS version_created_at, v.created_by_json AS version_created_by_json
  FROM artifacts a JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.current_version`;

export interface CreateArtifactInput {
  profile: string; title: string; kind: string; content: string;
  chatId?: string | null; jobId?: string | null; sources?: unknown;
}

export function createArtifact(root: string, input: CreateArtifactInput): Artifact {
  const profile = validateProfile(input.profile);
  const title = validateTitle(input.title);
  const kind = validateKind(input.kind);
  const content = validateContent(input.content);
  const by = provenance({ profile, chatId: input.chatId, jobId: input.jobId, sources: input.sources });
  const now = new Date().toISOString();
  const id = randomUUID();
  let db: Database.Database | null = null;
  try {
    db = openArtifactsStore(root);
    const write = db.transaction(() => {
      db!.prepare("INSERT INTO artifacts (id, profile, title, kind, current_version, created_at, updated_at, created_by_json) VALUES (?, ?, ?, ?, 1, ?, ?, ?)")
        .run(id, profile, title, kind, now, now, JSON.stringify(by));
      db!.prepare("INSERT INTO artifact_versions (artifact_id, version, title, content, created_at, created_by_json) VALUES (?, 1, ?, ?, ?, ?)")
        .run(id, title, content, now, JSON.stringify(by));
    });
    write();
  } catch (error) {
    failArtifact(root, profile, "create", error);
  } finally { db?.close(); }
  recordActivity(root, profile, "artifact", artifactCreatedLedgerSummary(title, kind, id));
  return { id, title, kind, profile, version: 1, createdAt: now, updatedAt: now, createdBy: by, content };
}

export interface UpdateArtifactInput {
  profile: string; content: string; title?: string;
  chatId?: string | null; jobId?: string | null; sources?: unknown;
}

export function updateArtifact(root: string, id: string, input: UpdateArtifactInput): Artifact {
  const profile = validateProfile(input.profile);
  const content = validateContent(input.content);
  const by = provenance({ profile, chatId: input.chatId, jobId: input.jobId, sources: input.sources });
  let result: Artifact | null = null;
  let db: Database.Database | null = null;
  try {
    db = openArtifactsStore(root);
    const write = db.transaction(() => {
      const row = db!.prepare(CURRENT_SELECT + " WHERE a.id = ?").get(id) as ArtifactRow | undefined;
      if (!row) throw new Error("Artifact not found: " + id);
      if (row.profile !== profile) throw new Error("Artifact " + id.slice(0, 8) + " belongs to profile " + row.profile + ", not " + profile);
      const current = rowToArtifact(row);
      const title = input.title !== undefined ? validateTitle(input.title) : current.title;
      const version = current.version + 1;
      const now = new Date().toISOString();
      db!.prepare("INSERT INTO artifact_versions (artifact_id, version, title, content, created_at, created_by_json) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, version, title, content, now, JSON.stringify(by));
      db!.prepare("UPDATE artifacts SET title = ?, current_version = ?, updated_at = ? WHERE id = ?")
        .run(title, version, now, id);
      result = { ...current, title, version, updatedAt: now, createdBy: by, content };
    });
    write();
  } catch (error) {
    failArtifact(root, profile, "update", error);
  } finally { db?.close(); }
  const done = result as Artifact | null;
  if (!done) throw new Error("Artifact not found: " + id);
  recordActivity(root, profile, "artifact", artifactUpdatedLedgerSummary(done.title, done.kind, done.version, id));
  return done;
}

// The ONE writers for the artifact lifecycle's success activity
// lines, so the scorecard's parsers below can never drift from
// the seams they count. Each shape is byte-identical to what the
// seams wrote inline before these writers existed. (The failure
// seam already rides its ONE writer, artifactFailureSummary
// above.)
export function artifactCreatedLedgerSummary(title: string, kind: string, id: string): string {
  return "Created artifact '" + title + "' (" + kind + ", v1) " + id.slice(0, 8);
}

export function artifactUpdatedLedgerSummary(title: string, kind: string, version: number, id: string): string {
  return "Updated artifact '" + title + "' (" + kind + ", v" + String(version) + ") " + id.slice(0, 8);
}

// The artifact lifecycle scorecard (2026-11-19, the
// measured-proof series): the artifact store's ledger classes
// (artifact / artifact-failed) have ledgered in fixed shapes
// since the store landed, but the classes were never folded, so
// how many deliverables SAM has created, how many were ever
// revised in place, and whether any artifact operation ever
// failed were invisible in aggregate (the library surfaces list
// per profile; they do not trend the lifecycle). Creates and
// updates are operator acts, so the verdict is attention only
// when an artifact operation failed or a line is unparseable,
// else clear - a failed store operation is the news. This text
// folds the two classes to counts only, on ONE line: created /
// updated / failed, the distinct-artifact count as a number
// only, and the total. No stamp, no actor, no title, no kind,
// no version, no id, no failure reason, and no verbatim summary
// enters the text - a title is owner content and never surfaces.
// A pure read: it creates nothing, updates nothing, and reads
// no artifact content - the artifact seams themselves are
// untouched.
export function parseArtifactCreatedSummary(summary: string): { id: string } | null {
  const m = /^Created artifact '.+' \((?:html|markdown), v1\) ([0-9a-f]{8})$/.exec(summary);
  if (!m) return null;
  return { id: m[1] };
}

export function parseArtifactUpdatedSummary(summary: string): { id: string; version: number } | null {
  const m = /^Updated artifact '.+' \((?:html|markdown), v(\d+)\) ([0-9a-f]{8})$/.exec(summary);
  if (!m || Number(m[1]) < 2) return null;
  return { id: m[2], version: Number(m[1]) };
}

export function parseArtifactFailedSummary(summary: string): Record<string, never> | null {
  if (!/^Artifact .+ failed: .+$/.test(summary)) return null;
  return {};
}

export function artifactScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact" });
  const failedLines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" });
  let created = 0;
  let updated = 0;
  let failed = 0;
  let unparseable = 0;
  const distinct = new Set<string>();
  for (const line of lines) {
    const createdParsed = parseArtifactCreatedSummary(line.summary);
    if (createdParsed) { created += 1; distinct.add(createdParsed.id); continue; }
    const updatedParsed = parseArtifactUpdatedSummary(line.summary);
    if (updatedParsed) { updated += 1; distinct.add(updatedParsed.id); continue; }
    unparseable += 1;
  }
  for (const line of failedLines) {
    if (!parseArtifactFailedSummary(line.summary)) { unparseable += 1; continue; }
    failed += 1;
  }
  const total = lines.length + failedLines.length;
  const parts: string[] = [];
  parts.push("Artifacts: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(created) + " created");
  parts.push(String(updated) + " updated");
  parts.push(String(failed) + " failed");
  parts.push(String(distinct.size) + " distinct artifacts");
  parts.push(String(total) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

// The artifact failed history scorecard (2026-11-23, the
// measured-proof series): the artifact store's touches ledger
// every failure as an "artifact-failed" line through the ONE
// writer above (artifactFailureSummary, fixed shape "Artifact
// <phase> failed: <reason>", capped 300; phases create / update
// / read, ridden by failArtifact from the store's create, update,
// and read doors, the actor the owning profile) - and while the
// lifecycle scorecard above folds those lines into its failed
// count, it parses them loosely (any phase word) and never splits
// them, so which door of the store that holds SAM's durable
// deliverables failed, and whether a line even carries a phase
// the store can write, was invisible in aggregate. Every failure
// line is by construction an artifact touch that did not
// complete its store work, so the verdict is attention when any
// failure was ever recorded or any line is unparseable, else
// clear. This parser is strict where the lifecycle parser is
// loose by design: only the three phases the store's doors
// write parse, and a non-empty reason is required and consumed,
// never printed - artifact titles and content never enter the
// writer's line and never enter this fold. A line from any
// other kind never parses. A pure read: it creates nothing,
// updates nothing, and reads no artifact content - the artifact
// seams themselves are untouched.
export type ArtifactPhase = "create" | "update" | "read";

export function parseArtifactFailedHistorySummary(summary: string): { phase: ArtifactPhase } | null {
  const m = /^Artifact (create|update|read) failed: ([\s\S]+)$/.exec(summary);
  if (!m) return null;
  if (!(m[2] ?? "").trim()) return null;
  return { phase: m[1] as ArtifactPhase };
}

export function artifactFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" });
  let failed = 0;
  let unparseable = 0;
  let create = 0;
  let update = 0;
  let read = 0;
  for (const line of lines) {
    const parsed = parseArtifactFailedHistorySummary(line.summary);
    if (parsed) {
      failed += 1;
      if (parsed.phase === "create") create += 1;
      else if (parsed.phase === "update") update += 1;
      else read += 1;
      continue;
    }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Artifact failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(create) + " create");
  parts.push(String(update) + " update");
  parts.push(String(read) + " read");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

/** Summaries for one profile (or every profile when none is named -
 *  the operator/CLI door), newest update first. A pure read on an
 *  install with no store returns [] and creates nothing. */
export function listArtifacts(root: string, profile?: string): ArtifactSummary[] {
  if (profile !== undefined) validateProfile(profile);
  if (!storeExists(root)) return [];
  let db: Database.Database | null = null;
  try {
    db = openArtifactsStore(root);
    const rows = (profile
      ? db.prepare(CURRENT_SELECT + " WHERE a.profile = ? ORDER BY a.updated_at DESC").all(profile)
      : db.prepare(CURRENT_SELECT + " ORDER BY a.updated_at DESC").all()) as ArtifactRow[];
    return rows.map(row => summaryOf(rowToArtifact(row)));
  } catch (error) {
    failArtifact(root, profile ?? "sam", "read", error);
  } finally { db?.close(); }
  throw new Error("unreachable artifact read");
}

export function getArtifact(root: string, id: string, profile?: string): Artifact | null {
  if (profile !== undefined) validateProfile(profile);
  if (!storeExists(root)) return null;
  let db: Database.Database | null = null;
  try {
    db = openArtifactsStore(root);
    const row = db.prepare(CURRENT_SELECT + " WHERE a.id = ?").get(id) as ArtifactRow | undefined;
    if (!row) return null;
    if (profile !== undefined && row.profile !== profile) return null;
    return rowToArtifact(row);
  } catch (error) {
    failArtifact(root, profile ?? "sam", "read", error);
  } finally { db?.close(); }
  return null;
}

function normalizeArtifactId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function describeArtifact(a: Pick<ArtifactSummary, "id" | "kind" | "version">): string {
  return a.id + " (kind \"" + a.kind + "\", version " + a.version + ")";
}

/** The artifact gate for the artifact show door
 *  (refusal-class sweep, 2026-11-29): CLI `artifacts show
 *  <id>` rode getArtifact with a raw id in the CLI door
 *  itself, so an unknown id - or a real artifact id typed
 *  folded (upper-case, or without its hyphens) - died on
 *  the bare "Artifact not found for profile X: <id>",
 *  naming the profile but no registry and offering no
 *  fold correction, at the door the owner uses to read
 *  back one durable deliverable with its content.
 *  artifactShowBlocker is the ONE source over the named
 *  profile's artifact registry for this door (the blocker
 *  takes the registry list, the approvalInspectBlocker
 *  shape for function stores): an exact id under the
 *  named profile reads no blocker - show is a pure read;
 *  anything else refuses with the value echoed and the
 *  profile's artifacts named as the registry, each
 *  described ONLY by id, kind, and version via
 *  describeArtifact - an artifact's title and content
 *  never enter a refusal - plus a fold correction when
 *  exactly one artifact id matches folded for case and
 *  separators via normalizeArtifactId. The registry is
 *  the NAMED profile's artifacts only: artifacts are
 *  visible only to their owning profile, so an artifact
 *  living under another profile is not in this door's
 *  registry and its existence never leaks into a refusal
 *  here. findArtifactForShow resolves through the blocker
 *  before anything is read back; the gate is resolution
 *  only, so an --at-version read on a resolved id still
 *  rides getArtifactVersion, whose own null (a version
 *  that does not exist on a real artifact) keeps its
 *  existing line. (The CLI option is --at-version, never
 *  --version: commander's program version flag eats
 *  --version on subcommands, so the door's old --version
 *  spelling printed the program version and read nothing
 *  - found in this run's hand QA.) getArtifact /
 *  getArtifactVersion keep their null
 *  contracts for internal callers (the dashboard and the
 *  chat tool ride them) - the seam stays as it is by
 *  design. */
/** The ONE source for an artifact door's unknown-id
 *  refusal text, shared by every CLI door that resolves
 *  an artifact id against the named profile's registry
 *  (show, versions, update): the value echoed, the
 *  profile's artifacts named as the registry, each
 *  described ONLY by id, kind, and version via
 *  describeArtifact - an artifact's title and content
 *  never enter a refusal - plus a fold correction when
 *  exactly one artifact id matches folded for case and
 *  separators via normalizeArtifactId. Returns null
 *  when the value IS an exact id in the registry. */
function artifactRegistryRefusal(artifacts: readonly Pick<ArtifactSummary, "id" | "kind" | "version">[], value: unknown, profile: string): string | null {
  if (typeof value === "string" && artifacts.some(a => a.id === value)) return null;
  const registry = artifacts.length ? artifacts.map(describeArtifact).join(", ") : "none";
  const target = typeof value === "string" ? normalizeArtifactId(value) : "";
  const matches = target ? artifacts.filter(a => normalizeArtifactId(a.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown artifact \"" + String(value) + "\" for profile \"" + profile + "\". Artifacts for profile \"" + profile + "\": " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}

export function artifactShowBlocker(artifacts: readonly Pick<ArtifactSummary, "id" | "kind" | "version">[], value: unknown, profile: string): string | null {
  return artifactRegistryRefusal(artifacts, value, profile);
}

/** The ONE source for why an artifact cannot be shown
 *  for this profile: the name is not in the profile
 *  registry (the same registry artifactProfileBlocker
 *  and artifactListBlocker read), so the profile is no
 *  profile and nothing was ever stored under it - yet
 *  the show door passed the raw name into its registry
 *  read, so a REAL artifact id under a phantom profile
 *  refused as "Unknown artifact" with the phantom's
 *  registry reading "none" (the refusal blamed the id
 *  for a profile that is no profile, and was
 *  byte-identical in shape to a registered profile that
 *  genuinely owns no such artifact), and a folded name
 *  died on the shape-only "Invalid artifact profile",
 *  naming no registry and offering no correction - two
 *  bad answers at the door the owner uses to read back
 *  one durable deliverable with its content, while
 *  create / update / list on the same command group
 *  already resolved the same value through the registry
 *  (live proof 2026-11-30: the live store's real id
 *  c1238b3a under --profile nosuchprofile printed
 *  "Unknown artifact ... Artifacts for profile
 *  \"nosuchprofile\": none", exactly the registered
 *  second-shift's answer for that id, while SAM and
 *  "Second Shift" died on the bare shape error). The
 *  store's writer set IS the profile registry alone
 *  (every creation door rides artifactProfileBlocker;
 *  the chat tool names its actor by construction), and
 *  profiles are never deleted, so no stored profile can
 *  be phantomed out by this gate. When exactly one
 *  valid profile matches the bad name folded for case
 *  and separators, the refusal names it. Null means
 *  the profile can be named. getArtifact itself keeps
 *  its permissive contract for internal callers (the
 *  dashboard and the chat tool ride it) - it is NOT
 *  gated here. */
export function artifactShowProfileBlocker(root: string, profile: string): string | null {
  return artifactProfileRefusal(root, profile, "artifacts show filter");
}

/** The CLI artifacts show door's gated read: the
 *  door's --profile resolves through
 *  artifactShowProfileBlocker FIRST, before the id is
 *  looked up at all, and only a resolved profile's
 *  registry is read for the id - so a refusal for a bad
 *  profile names the profile registry, and the id
 *  refusal that follows it is then the true answer for
 *  a real profile. The resolution runs BEFORE
 *  getArtifact on purpose: a refused show reads no
 *  artifact and creates no artifacts store. The gate
 *  is resolution only, so an --at-version read on a
 *  resolved id still rides getArtifactVersion, whose
 *  own null keeps its existing line. */
export function findArtifactForShow(root: string, id: string, profile: string): Artifact {
  const profileBlocker = artifactShowProfileBlocker(root, profile);
  if (profileBlocker) throw new Error(profileBlocker);
  const found = getArtifact(root, id, profile);
  if (found) return found;
  throw new Error(artifactShowBlocker(listArtifacts(root, profile), id, profile) ?? "Unknown artifact \"" + id + "\" for profile \"" + profile + "\"");
}

/** The artifact gates for the artifact versions and
 *  update doors (refusal-class sweep, 2026-11-29): CLI
 *  `artifacts versions <id>` rode listArtifactVersions
 *  with a raw id in the CLI door itself, so an unknown
 *  id - or a real artifact id typed folded - printed an
 *  empty list and exited 0, a silent empty read at the
 *  door the owner uses to read back one deliverable's
 *  version history (every artifact carries at least
 *  version 1, so an empty list is always a wrong id,
 *  never a true answer); and CLI `artifacts update
 *  <id>` rode updateArtifact with a raw id, so the same
 *  wrong id died on the bare "Artifact not found: <id>"
 *  naming no profile and no registry and offering no
 *  fold correction - and the refusal landed INSIDE the
 *  store seam, so a typo at the door wrote an
 *  artifact-failed ledger line and moved the
 *  failed-history scorecard, recording a store failure
 *  that never happened. artifactVersionsBlocker /
 *  artifactUpdateBlocker are the ONE source over the
 *  named profile's artifact registry for their doors
 *  (the blocker takes the registry list, the
 *  artifactShowBlocker shape; the refusal text itself
 *  rides the one shared artifactRegistryRefusal across
 *  all three artifact doors): an exact id under the
 *  named profile reads no blocker; anything else
 *  refuses with the shared text. The registry is the
 *  NAMED profile's artifacts only, so an artifact
 *  living under another profile is not in these doors'
 *  registry and its existence never leaks into a
 *  refusal here. findArtifactForVersions /
 *  findArtifactForUpdate resolve through their blocker
 *  before anything is listed or versioned and return
 *  the registry summary, so the doors ride the resolved
 *  canonical id; the gates are resolution only, so
 *  versions then lists through listArtifactVersions
 *  and update then rides updateArtifact, whose own
 *  contracts (including the belongs-to refusal for an
 *  internal caller passing a cross-profile id
 *  directly) stay exactly as they are - and a refused
 *  update writes NO artifact-failed line, because the
 *  refusal happens at the door before the store seam
 *  is reached. listArtifactVersions / updateArtifact
 *  keep their contracts for internal callers (the
 *  dashboard and the chat tool ride them) - the seams
 *  stay as they are by design. */
export function artifactVersionsBlocker(artifacts: readonly Pick<ArtifactSummary, "id" | "kind" | "version">[], value: unknown, profile: string): string | null {
  return artifactRegistryRefusal(artifacts, value, profile);
}

/** The ONE source for why an artifact's versions cannot
 *  be listed for this profile: the name is not in the
 *  profile registry (the same registry
 *  artifactProfileBlocker, artifactListBlocker, and
 *  artifactShowProfileBlocker read), so the profile is
 *  no profile and nothing was ever stored under it - yet
 *  the versions door passed the raw name into its
 *  registry read, so a REAL artifact id under a phantom
 *  profile refused as "Unknown artifact" with the
 *  phantom's registry reading "none" (the refusal blamed
 *  the id for a profile that is no profile, and was
 *  byte-identical in shape to a registered profile that
 *  genuinely owns no such artifact), and a folded name
 *  died on the shape-only "Invalid artifact profile",
 *  naming no registry and offering no correction - two
 *  bad answers at the door the owner uses to read back
 *  one durable deliverable's version history, while
 *  create / update / list / show on the same command
 *  group already resolved the same value through the
 *  registry (live proof 2026-11-30: the live store's
 *  real id c1238b3a under --profile nosuchprofile printed
 *  "Unknown artifact ... Artifacts for profile
 *  \"nosuchprofile\": none", exactly the registered
 *  second-shift's answer for that id, while SAM and
 *  "Second Shift" died on the bare shape error). The
 *  store's writer set IS the profile registry alone
 *  (every creation door rides artifactProfileBlocker;
 *  the chat tool names its actor by construction), and
 *  profiles are never deleted, so no stored profile can
 *  be phantomed out by this gate. When exactly one
 *  valid profile matches the bad name folded for case
 *  and separators, the refusal names it. Null means
 *  the profile can be named. listArtifactVersions
 *  itself keeps its permissive contract for internal
 *  callers (the dashboard and the chat tool ride it) -
 *  it is NOT gated here. */
export function artifactVersionsProfileBlocker(root: string, profile: string): string | null {
  return artifactProfileRefusal(root, profile, "artifacts versions filter");
}

/** The CLI artifacts versions door's gated read: the
 *  door's --profile resolves through
 *  artifactVersionsProfileBlocker FIRST, before the id
 *  is looked up at all, and only a resolved profile's
 *  registry is read for the id - so a refusal for a bad
 *  profile names the profile registry, and the id
 *  refusal that follows it is then the true answer for
 *  a real profile. The resolution runs BEFORE
 *  listArtifacts on purpose: a refused versions reads
 *  no artifact and creates no artifacts store. The gate
 *  is resolution only, so the door then lists through
 *  listArtifactVersions, whose own contract stays
 *  exactly as it is. */
export function findArtifactForVersions(root: string, id: string, profile: string): ArtifactSummary {
  const profileBlocker = artifactVersionsProfileBlocker(root, profile);
  if (profileBlocker) throw new Error(profileBlocker);
  const registry = listArtifacts(root, profile);
  const blocker = artifactVersionsBlocker(registry, id, profile);
  if (blocker) throw new Error(blocker);
  return registry.find(a => a.id === id) as ArtifactSummary;
}

export function artifactUpdateBlocker(artifacts: readonly Pick<ArtifactSummary, "id" | "kind" | "version">[], value: unknown, profile: string): string | null {
  return artifactRegistryRefusal(artifacts, value, profile);
}

export function findArtifactForUpdate(root: string, id: string, profile: string): ArtifactSummary {
  const registry = listArtifacts(root, profile);
  const blocker = artifactUpdateBlocker(registry, id, profile);
  if (blocker) throw new Error(blocker);
  return registry.find(a => a.id === id) as ArtifactSummary;
}

/** One historical version of an artifact, or null. Versions are
 *  immutable: this is the only read for them and there is no write. */
export function getArtifactVersion(root: string, id: string, version: number, profile?: string): Artifact | null {
  if (profile !== undefined) validateProfile(profile);
  if (!Number.isInteger(version) || version < 1) return null;
  if (!storeExists(root)) return null;
  let db: Database.Database | null = null;
  try {
    db = openArtifactsStore(root);
    const head = db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as Omit<ArtifactRow, "content" | "version_created_at" | "version_created_by_json"> | undefined;
    if (!head) return null;
    if (profile !== undefined && head.profile !== profile) return null;
    const v = db.prepare("SELECT title, content, created_at, created_by_json FROM artifact_versions WHERE artifact_id = ? AND version = ?").get(id, version) as { title: string; content: string; created_at: string; created_by_json: string } | undefined;
    if (!v) return null;
    const artifact: Artifact = {
      id: head.id, title: v.title, kind: head.kind as ArtifactKind, profile: head.profile,
      version, createdAt: head.created_at, updatedAt: v.created_at,
      createdBy: parseProvenance(v.created_by_json, head.profile), content: v.content,
    };
    assertArtifactId(artifact);
    assertArtifactProfile(artifact);
    assertArtifactTitle(artifact);
    assertArtifactVersion(artifact);
    assertArtifactVersion({ version: head.current_version });
    assertArtifactCreatedAt(artifact);
    assertArtifactUpdatedAt(artifact);
    assertArtifactContent(artifact);
    assertArtifactProvenance(artifact);
    return artifact;
  } catch (error) {
    failArtifact(root, profile ?? "sam", "read", error);
  } finally { db?.close(); }
  return null;
}

export function listArtifactVersions(root: string, id: string, profile?: string): ArtifactVersionSummary[] {
  if (profile !== undefined) validateProfile(profile);
  if (!storeExists(root)) return [];
  let db: Database.Database | null = null;
  try {
    db = openArtifactsStore(root);
    const head = db.prepare("SELECT profile FROM artifacts WHERE id = ?").get(id) as { profile: string } | undefined;
    if (!head) return [];
    if (profile !== undefined && head.profile !== profile) return [];
    assertArtifactProfile({ profile: head.profile });
    const rows = db.prepare("SELECT version, title, content, created_at, created_by_json FROM artifact_versions WHERE artifact_id = ? ORDER BY version").all(id) as Array<{ version: number; title: string; content: string; created_at: string; created_by_json: string }>;
    return rows.map(r => {
      assertArtifactTitle({ title: r.title });
      assertArtifactVersion({ version: r.version });
      assertArtifactCreatedAt({ createdAt: r.created_at });
      assertArtifactContent({ content: r.content });
      const createdBy = parseProvenance(r.created_by_json, head.profile);
      assertArtifactProvenance({ createdBy });
      return {
        version: r.version, title: r.title, createdAt: r.created_at,
        createdBy,
        contentBytes: artifactContentBytes(r.content),
      };
    });
  } catch (error) {
    failArtifact(root, profile ?? "sam", "read", error);
  } finally { db?.close(); }
  return [];
}

/** The artifacts one chat produced or revised, newest first - the
 *  seam the dashboard's chat-reply affordance rides: a turn's
 *  artifact calls stamp their chat id in the version provenance. */
export function artifactsForChat(root: string, chatId: string): ArtifactSummary[] {
  return listArtifacts(root).filter(a => a.createdBy.chatId === chatId);
}

// ----------------------------------------------------------------
// Reading: markdown rendering + the reading shell. Markdown is
// escaped FIRST and only a small formatting subset is applied to
// the escaped text, so a document can never inject markup into the
// shell. HTML artifacts never render in the shell's own origin:
// they ride the sandboxed frame at the content path.
// ----------------------------------------------------------------

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function inlineMarkdown(escaped: string): string {
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, '<a href="$2" rel="noreferrer noopener">$1</a>');
}

export function renderMarkdownArtifact(content: string): string {
  const lines = (content ?? "").replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;
  const flushParagraph = () => {
    if (paragraph.length) { out.push("<p>" + inlineMarkdown(escapeHtml(paragraph.join(" "))) + "</p>"); paragraph = []; }
  };
  const flushList = () => {
    if (list.length) { out.push("<ul>" + list.map(item => "<li>" + inlineMarkdown(escapeHtml(item)) + "</li>").join("") + "</ul>"); list = []; }
  };
  for (const line of lines) {
    if (code !== null) {
      if (/^```/.test(line)) { out.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>"); code = null; }
      else code.push(line);
      continue;
    }
    if (/^```/.test(line)) { flushParagraph(); flushList(); code = []; continue; }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph(); flushList();
      const level = heading[1].length;
      out.push("<h" + String(level) + ">" + inlineMarkdown(escapeHtml(heading[2])) + "</h" + String(level) + ">");
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) { flushParagraph(); list.push(bullet[1]); continue; }
    if (!line.trim()) { flushParagraph(); flushList(); continue; }
    flushList();
    paragraph.push(line.trim());
  }
  if (code !== null) out.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
  flushParagraph(); flushList();
  return out.join("\n");
}

const SHELL_CSS = "body{font-family:system-ui,sans-serif;margin:0;background:#101113;color:#f2f3f5}header{padding:18px 22px;border-bottom:1px solid #303137}header h1{font-size:20px;margin:0 0 6px}header p{margin:0;color:#a8a399;font-size:13px}main{max-width:860px;margin:0 auto;padding:24px 22px 48px;line-height:1.65}main h1{font-size:28px}main h2{font-size:22px}main h3{font-size:18px}pre{background:#1a1b1e;border:1px solid #303137;border-radius:10px;padding:14px;overflow:auto}code{font-family:ui-monospace,Menlo,monospace;font-size:.92em}a{color:#9fc3ff}iframe{width:100%;height:calc(100dvh - 130px);border:0;background:#fff}.versions{max-width:860px;margin:0 auto;padding:0 22px 28px;color:#a8a399;font-size:13px}.versions a{color:#9fc3ff}";

/** The reading page for one artifact version: chrome (title, kind,
 *  version, provenance, version history) around either the rendered
 *  markdown or the sandboxed HTML frame. This page is served at the
 *  token-free stable path /artifact/<id>; the raw HTML of an html
 *  artifact is served separately at /artifact/<id>/content under
 *  ARTIFACT_CONTENT_CSP. */
export function artifactReadingHtml(artifact: Artifact, versions: ArtifactVersionSummary[]): string {
  const title = escapeHtml(artifact.title);
  const meta = artifact.kind + " · version " + String(artifact.version) + " · profile " + escapeHtml(artifact.profile)
    + " · updated " + escapeHtml(artifact.updatedAt)
    + (artifact.createdBy.chatId ? " · from chat " + escapeHtml(artifact.createdBy.chatId.slice(0, 8)) : "")
    + (artifact.createdBy.jobId ? " · job " + escapeHtml(artifact.createdBy.jobId.slice(0, 8)) : "");
  const sources = artifact.createdBy.sources.length
    ? "<p>Sources: " + artifact.createdBy.sources.map(s => "[" + String(s.n) + "] " + escapeHtml(s.descriptor)).join(" · ") + "</p>"
    : "";
  const body = artifact.kind === "markdown"
    ? renderMarkdownArtifact(artifact.content)
    : '<iframe title="' + title + '" sandbox="' + ARTIFACT_FRAME_SANDBOX + '" src="' + artifactPath(artifact.id) + "/content?version=" + String(artifact.version) + '"></iframe>';
  const history = versions.length > 1
    ? '<div class="versions">History: ' + versions.map(v =>
      v.version === artifact.version
        ? "<strong>v" + String(v.version) + "</strong>"
        : '<a href="' + artifactPath(artifact.id) + "?version=" + String(v.version) + '">v' + String(v.version) + "</a>",
    ).join(" · ") + "</div>"
    : "";
  return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>"
    + title + " · S.A.M. Artifact</title><style>" + SHELL_CSS + "</style></head><body><header><h1>" + title + "</h1><p>"
    + meta + "</p>" + sources + "</header><main>" + body + "</main>" + history + "</body></html>";
}
