import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { discoverSkills, parseSkillMetadata } from "./skills.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

// skills.sh, the open agent skills directory, wired into SAM natively.
// Find: the directory's public search API (no key). Install: the skill's
// directory fetched from its GitHub repo, validated file by file, and placed
// where SAM's discovery already looks (.agents/skills). SAM reads skills as
// untrusted reference and never executes their content; installing one is a
// change to what SAM knows, so in chat it rides the approval gate, and on the
// CLI it is the operator's own act. Every install is provenance-recorded.
export interface RegistrySkill { id: string; source: string; skillId: string; name: string; installs: number; installRef: string | null }
export interface InstalledSkill { name: string; source: string; ref: string; files: number; installedAt: string; actor: string }
const apiBase = () => process.env.SKILLS_API_URL ?? "https://skills.sh";
const ghApi = () => process.env.SKILLS_GITHUB_API_URL ?? "https://api.github.com";
const ghRaw = () => process.env.SKILLS_GITHUB_RAW_URL ?? "https://raw.githubusercontent.com";
const MAX_FILES = 40;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;

async function getText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": "SAM skill registry", Accept: "text/plain, application/json" }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error("Fetch failed (HTTP " + res.status + ") for " + url.split("?")[0]);
  return await res.text();
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
async function getJson(url: string): Promise<Record<string, unknown>> {
  const text = await getText(url);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("Registry returned invalid JSON"); }
  if (!isPlainRecord(parsed)) throw new Error("Registry returned an invalid response");
  return parsed;
}

export async function searchSkillRegistry(query: string, limit = 10): Promise<RegistrySkill[]> {
  const q = query.trim();
  if (q.length < 2 || q.length > 100) throw new Error("Search query must be 2 to 100 characters");
  const n = Math.min(25, Math.max(1, Math.floor(limit) || 10));
  const data = await getJson(apiBase() + "/api/search?q=" + encodeURIComponent(q) + "&limit=" + n);
  if (data.error !== undefined && data.error !== null) throw new Error("Registry returned an invalid response");
  if (data.skills !== undefined && !Array.isArray(data.skills)) throw new Error("Registry returned an invalid response");
  const rawRows = Array.isArray(data.skills) ? data.skills : [];
  if (rawRows.some(r => !isPlainRecord(r))) throw new Error("Registry returned an invalid response");
  const rows = rawRows as Array<Record<string, unknown>>;
  // The row FIELDS this reader keys on are graded too
  // (2026-12-03, hourly run 19:04 EST): the 10:04 grading
  // stopped at plain-object rows, so the String(...) coercion
  // below folded a numeric name into a skill named "42", an
  // object name or source into "[object Object]" (the source
  // passing the filter below), an array id into "a,b", and a
  // numeric skillId into the composed installRef
  // "acme/widgets@42" - the ref the model copies verbatim -
  // while a string installs count silently read 0. A present,
  // non-null id / source / skillId / name must be a string
  // and a present, non-null installs a number, under the
  // standing named error (no payload bytes); absent or null
  // fields keep the standing defaults, so a sparse legitimate
  // row still reads exactly as before.
  for (const r of rows) {
    for (const field of ["id", "source", "skillId", "name"] as const) {
      if (r[field] !== undefined && r[field] !== null && typeof r[field] !== "string") throw new Error("Registry returned an invalid response");
    }
    if (r.installs !== undefined && r.installs !== null && typeof r.installs !== "number") throw new Error("Registry returned an invalid response");
    // The installs count itself is graded too (hourly run
    // 2026-12-04 07:04 EST): the 19:04 grading stopped at
    // typeof number, while the returned count is the evidence
    // the model ranks by (the sam_search_skills description
    // says to prefer the highest-installs result) - an
    // installs carried as 42.9 or -5 resolved as that count,
    // and one carried as 9007199254740993 resolved silently
    // rounded to 9007199254740992, counts that cannot exist
    // presented as the registry's stated popularity. A
    // present, non-null installs must now be a non-negative
    // safe integer under the standing named error (no
    // payload bytes), the count discipline the stack watch
    // readers took at 00:04; absent or null installs keep
    // the standing read (0 below).
    if (r.installs !== undefined && r.installs !== null && (!Number.isSafeInteger(r.installs) || (r.installs as number) < 0)) throw new Error("Registry returned an invalid response");
  }
  return rows.map(r => {
    const source = String(r.source ?? ""); const skillId = String(r.skillId ?? "");
    // The install route is GitHub-only, so a result gets a ready-made
    // installRef only when its source is a GitHub owner/repo (GitHub
    // owners never contain a dot; a dotted source like
    // skills.volces.com is hosted elsewhere). Composing a ref from
    // the row id instead produced owner "skills.volces.com" and a
    // GitHub 404 - the model now copies installRef verbatim, or
    // picks a different result when it is null.
    const installRef = skillId && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/.test(source) ? source + "@" + skillId : null;
    return {
      id: String(r.id ?? ""), source, skillId,
      name: String(r.name ?? ""), installs: typeof r.installs === "number" ? r.installs : 0, installRef,
    };
  }).filter(r => r.source && r.name);
}

export function parseSkillRef(ref: string): { owner: string; repo: string; skill?: string } {
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:[@/]([A-Za-z0-9_.-]+))?$/.exec(ref.trim());
  if (!m) throw new Error("Skill reference must look like owner/repo or owner/repo@skill-name");
  if (m[1].includes(".")) throw new Error("Skill reference owner \"" + m[1] + "\" is not a GitHub owner (GitHub names never contain a dot) - this skill is hosted outside GitHub and cannot be installed through the registry route; pick a search result with an installRef");
  return { owner: m[1], repo: m[2], skill: m[3] };
}

function installsFile(root: string): string { return join(resolve(root), ".sam", "skill-installs.json"); }
function installsDbFile(root: string): string { return join(resolve(root), ".sam", "skill-installs.db"); }
// State convergence (UNIFICATION item 4, twentieth store): the skill
// provenance registry is SQLite (.sam/skill-installs.db, the drafts
// pattern), one row per installed skill keyed by its name holding the
// record's full JSON, rowid order = the old file order. The old
// skill-installs.json was rewritten whole on every install and every
// remove, with writers in the CLI and in every process that executes
// an approved or smart-auto skill proposal through the ONE gate, so
// two writers holding the same snapshot silently lost the second
// one's change: an installed skill's provenance could vanish (its
// files orphaned from the registry the curator checks), or a removed
// skill's record could resurrect, claiming provenance for a directory
// that is gone. Here each mutation is a single-row INSERT or DELETE,
// and connections carry a busy_timeout so a writer waits out a peer's
// transaction instead of dying on "database is locked". First open
// imports a legacy skill-installs.json in file order and renames it
// skill-installs.json.migrated - imported, never deleted; a malformed
// file or a non-array payload imports nothing and is left in place
// (the migrated shape reads it as no installs, exactly the old
// forgiving contract). A pure read on an install with neither file
// creates nothing. The P9 backup snapshots every .sam/*.db
// generically, so the migrated store is carried with no backup change.
// Failure visibility (gap found 2026-11-15, hourly run
// 21:04 EST): the skill installs store holds the registry
// provenance registry - each installed skill's name,
// source, ref, file count, install time, and actor -
// and every touch opened it raw. installedSkills rides
// status.ts (the dashboard status payload and the CLI
// overview), the CLI skills verbs, and the skill curator
// in skill-author.ts; the row writes ride installSkill
// (the ONE gate's approved and smart-auto installs),
// updateInstalledSkill, and removeInstalledSkill. A dead
// skill-installs.db threw into whichever catch wrapped
// the call with the seam unnamed, and no
// skill-installs-store-failed kind existed, so the class
// was uncountable, and any reader folding a dead store
// as "no installs" would silently empty the provenance
// registry dressed as a fresh install - an installed
// skill's files orphaned from the registry the curator
// checks, or a removed skill's record resurrecting
// invisibly. Now the store's touches own their failure
// (the parallel precedent): a failed touch ledgers ONE
// skill-installs-store-failed line (phase read for
// installedSkills / findInstalledRow, write for
// insertInstalledRow / updateInstalledSkill /
// removeInstalledSkill and every mutation door riding
// them; actor sam; the verbatim reason collapsed and
// capped; never any install record - sources and refs
// are the install's data, not failure data), tags the
// error, and rethrows exactly, so every caller's
// handling is unchanged and reads still fail closed. A
// touch already ledgered by an inner door keeps its one
// line and gains no second. Validation errors (skill-ref
// shape refusals) are not store failures and ledger
// nothing. An absent store still reads empty with no
// line and creates nothing, and torn row payloads still
// parse forgiving - only the store touch is guarded.
export type SkillInstallsStorePhase = "read" | "write";

export function skillInstallsStoreFailureSummary(phase: SkillInstallsStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Skill installs store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a skill-installs-store-failed line carries (census sprint
 * 2026-11-17): recordSkillInstallsStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function skillInstallsStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordSkillInstallsStoreFailure(root: string, phase: SkillInstallsStorePhase, error: unknown): void {
  const reason = skillInstallsStoreFailureReason(error);
  recordActivity(root, "sam", "skill-installs-store-failed", skillInstallsStoreFailureSummary(phase, reason));
}

function tagSkillInstallsStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { skillInstallsStoreLedgered?: boolean }).skillInstallsStoreLedgered = true;
  }
}

export function isSkillInstallsStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { skillInstallsStoreLedgered?: boolean }).skillInstallsStoreLedgered === true;
}

function failSkillInstallsStore(root: string, phase: SkillInstallsStorePhase, error: unknown): never {
  if (!isSkillInstallsStoreLedgered(error)) recordSkillInstallsStoreFailure(root, phase, error);
  tagSkillInstallsStoreLedgered(error);
  throw error;
}

function openInstallsGuarded(root: string, phase: SkillInstallsStorePhase): Database.Database {
  try { return openInstallsStore(root); }
  catch (error) { failSkillInstallsStore(root, phase, error); }
}
function openInstallsStore(root: string): Database.Database {
  const dir = join(resolve(root), ".sam");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("Unsafe SAM state directory");
  const db = openDatabase(installsDbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS skill_installs (name TEXT PRIMARY KEY, data TEXT NOT NULL)");
  migrateLegacyInstalls(db, root);
  return db;
}
function migrateLegacyInstalls(db: Database.Database, root: string): void {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_installs").get() as { n: number };
  if (n > 0) return;
  const file = installsFile(root);
  if (!existsSync(file)) return;
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (!Array.isArray(data)) return;
  const insert = db.prepare("INSERT OR IGNORE INTO skill_installs (name, data) VALUES (?, ?)");
  const importAll = db.transaction((rows: unknown[]) => {
    for (const raw of rows) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Partial<InstalledSkill>;
      if (typeof rec.name !== "string" || !rec.name) continue;
      insert.run(rec.name, JSON.stringify(rec));
    }
  });
  importAll(data);
  renameSync(file, file + ".migrated");
}
function rowToInstalled(data: string): InstalledSkill | null {
  try { const value: unknown = JSON.parse(data); return value && typeof value === "object" ? value as InstalledSkill : null; }
  catch { return null; }
}
// Stored name shape grading (gap found 2026-12-09, hourly
// run 16:04 EST): rowToInstalled cast each stored row's
// JSON straight to InstalledSkill with no grades at all,
// so a stored name rode the fold ungraded while name IS
// the install's key and identity - it is the row's
// primary key, installedSkills feeds the dashboard status
// and the skill curator, skillRemoveBlocker /
// findInstalledSkill name the registry by it,
// updateInstalledSkill patches by it, and
// removeInstalledSkill joins it into the filesystem path
// it recursively deletes, so a traversal name is a path,
// not a label. Proven against the built dist on scratch
// beside one clean install: records stored with name "",
// " Alpha-Skill", "ALPHA-SKILL", "a b", "../escape",
// "a/b", "-bad", "_bad", 42, null, true, {}, [], or a
// 101-char string all read back raw through
// installedSkills() unnamed, and a record stored with
// name absent read back with the field silently missing.
// The writers grade the shape by construction -
// installSkill, the only creation writer, takes its name
// from parseSkillMetadata, which refuses any name over
// 100 chars or not matching /^[a-z0-9][a-z0-9_-]*$/, and
// the legacy migration imports only a record whose name
// is a non-empty string, keyed by that name (its fixtures
// carry ordinary names inside that shape) - the read fold
// is the one place it rides bare. The readers
// (installedSkills and findInstalledRow - rowToInstalled's
// only consumers) now grade every returned record through
// assertInstalledSkillName (a string of length 1..100
// matching /^[a-z0-9][a-z0-9_-]*$/ - the writers' exact
// shape; anything else dies on "Installed skill name is
// not a valid skill name", shape only, never a value - a
// name can be pasted into operator surfaces, so the stored
// value never enters an error), with the grade running
// after both doors' store-touch try closes (the links
// precedent: a shape failure is not a store failure and
// ledgers no skill-installs-store-failed line of its own),
// propagating plainly into every caller's standing catch.
// updateInstalledSkill and removeInstalledSkill ride
// findInstalledRow, so a write against a misshapen record
// fails at its read instead of patching blind or deleting
// by a misshapen path. rowToInstalled keeps its torn-JSON
// contract (an unparseable row still reads as no install;
// only a parsed record is graded). This opens the skill
// installs registry grading series at its first field.
export function assertInstalledSkillName(record: InstalledSkill): void {
  const name = (record as { name?: unknown }).name;
  if (typeof name !== "string" || name.length < 1 || name.length > 100 || !/^[a-z0-9][a-z0-9_-]*$/.test(name)) throw new Error("Installed skill name is not a valid skill name");
}
// Stored source shape grading (gap found 2026-12-09, hourly
// run 17:04 EST): the name grade above left source riding
// the fold ungraded beside it, while source IS the
// install's provenance - the GitHub owner/repo the skill
// was fetched from. installedSkills feeds the dashboard
// status and the CLI skills views, the install / remove
// ledger summaries print the source as the install's
// origin, and findInstalledSkill serves the whole record
// to the remove door and the curator, so a misshapen
// source serves a false origin for a skill SAM trusts as
// reference, and a non-string source folds into those
// summaries as "42" / "[object Object]" dressed as
// provenance. Proven against the built dist on scratch
// beside one clean install: records stored with source
// "", "acme", "acme/", "/widgets", "acme/widgets/extra",
// "ac.me/widgets", "a b/widgets", "acme/wid gets",
// "acme/widgets ", " acme/widgets", "acme//widgets", 42,
// null, true, {}, [], or 123.5 all read back raw through
// installedSkills() unnamed, and a record stored with
// source absent read back with the field silently
// missing. The writers grade the shape by construction -
// installSkill, the only creation writer, sets source to
// owner + "/" + repo from fetchSkillCandidates, where
// parseSkillRef binds both segments to [A-Za-z0-9_.-]+
// and then refuses an owner containing a dot outright
// (GitHub names never contain a dot), and the legacy
// migration imports records as stored keyed only by name
// (its fixtures, "owner/repo", and the live installs sit
// inside that shape) - the read fold is the one place it
// rides bare. The readers (installedSkills and
// findInstalledRow) now grade every returned record
// through assertInstalledSkillSource beside
// assertInstalledSkillName (a string matching
// /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/ - exactly one slash
// joining a dot-free owner and a repo, the writers' exact
// shape; anything else dies on "Installed skill source is
// not a valid skill source", shape only, never a value -
// a source can be pasted into operator surfaces, so the
// stored value never enters an error), with the grade
// running after both doors' store-touch try closes (the
// name precedent: a shape failure is not a store failure
// and ledgers no skill-installs-store-failed line of its
// own), propagating plainly into every caller's standing
// catch. updateInstalledSkill and removeInstalledSkill
// ride findInstalledRow, so a write against a misshapen
// record fails at its read instead of summarizing or
// removing by a false origin. rowToInstalled keeps its
// torn-JSON contract. This is the skill installs registry
// grading series' second field, after name.
export function assertInstalledSkillSource(record: InstalledSkill): void {
  const source = (record as { source?: unknown }).source;
  if (typeof source !== "string" || !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(source)) throw new Error("Installed skill source is not a valid skill source");
}
// Stored ref shape grading (gap found 2026-12-09, hourly
// run 18:04 EST): the name and source grades above left
// ref riding the fold ungraded beside them, while ref IS
// the install's exact re-install reference - the
// owner/repo[@skill] string installSkill was invoked
// with. installedSkills feeds the dashboard status and
// the CLI skills views, and findInstalledSkill serves
// the whole record to the remove door and the curator,
// so a misshapen ref serves a false, unusable re-install
// reference for a skill SAM trusts as reference, and a
// non-string ref folds into those surfaces as "42" /
// "[object Object]" dressed as a reference. Proven
// against the built dist on scratch beside one clean
// install: records stored with ref "", "acme", "acme/",
// "/widgets", "ac.me/widgets@x", "acme/widgets@",
// "acme/widgets@a b", "acme//widgets",
// "acme/widgets/extra/more", " acme/widgets",
// "acme/widgets ", "acme/widgets@@x", 42, null, true,
// {}, [], or 123.5 all read back raw through
// installedSkills() unnamed, and a record stored with
// ref absent read back with the field silently missing.
// The writers grade the shape by construction -
// installSkill, the only creation writer, stores its ref
// argument verbatim, and that argument reaches the
// record only after fetchSkillCandidates runs
// parseSkillRef over it, which binds owner / repo /
// optional skill segments to [A-Za-z0-9_.-]+ joined by
// exactly one slash and an optional @ or / skill
// segment, and refuses an owner containing a dot
// outright (GitHub names never contain a dot); the refs
// SAM itself composes (the search installRef, source +
// "@" + skillId) and all four live installs are the
// unpadded exact form of that shape, and the legacy
// migration imports records as stored keyed only by
// name (its fixtures, "owner/repo", sit inside that
// shape) - the read fold is the one place it rides bare.
// The readers (installedSkills and findInstalledRow) now
// grade every returned record through
// assertInstalledSkillRef beside assertInstalledSkillName
// and assertInstalledSkillSource (a string matching
// /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+(?:[@/][A-Za-z0-9_.-]+)?$/
// - exactly one slash joining a dot-free owner and a
// repo, with an optional @ or / skill segment, the
// writers' exact shape; anything else dies on "Installed
// skill ref is not a valid skill ref", shape only, never
// a value - a ref can be pasted into operator surfaces,
// so the stored value never enters an error), with the
// grade running after both doors' store-touch try closes
// (the name precedent: a shape failure is not a store
// failure and ledgers no skill-installs-store-failed
// line of its own), propagating plainly into every
// caller's standing catch. updateInstalledSkill and
// removeInstalledSkill ride findInstalledRow, so a write
// against a misshapen record fails at its read instead
// of patching or removing by a false reference.
// rowToInstalled keeps its torn-JSON contract. This is
// the skill installs registry grading series' third
// field, after name and source.
export function assertInstalledSkillRef(record: InstalledSkill): void {
  const ref = (record as { ref?: unknown }).ref;
  if (typeof ref !== "string" || !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+(?:[@/][A-Za-z0-9_.-]+)?$/.test(ref)) throw new Error("Installed skill ref is not a valid skill ref");
}
// Stored files shape grading (gap found 2026-12-09, hourly
// run 19:04 EST): the name, source, and ref grades above
// left files riding the fold ungraded beside them, while
// files IS the install's written-file count - the size
// fact of the install. installedSkills feeds the dashboard
// status and the CLI skills views, and findInstalledSkill
// serves the whole record to the remove door and the
// curator, so a misshapen files serves a false size for a
// skill SAM trusts as reference, and a non-number files
// folds into those surfaces as "many" / "[object Object]"
// dressed as a count. Proven against the built dist on
// scratch beside one clean install: records stored with
// files 0, -1, 42.5, 1000, "2", "many", null, true, {},
// or [] all read back raw through installedSkills()
// unnamed, and a record stored with files absent read
// back with the field silently missing. The writers grade
// the shape by construction - installSkill, the only
// creation writer, counts written starting at the
// SKILL.md write and adds one per additional file written
// out of files.slice(0, MAX_FILES) with MAX_FILES 40, and
// inserts the record only after that counting completes,
// so a stored files is an integer from 1 to 41; the
// legacy migration imports records as stored keyed only
// by name (its fixtures, files 1, and all four live
// installs, files 1 / 4 / 1 / 1, sit inside that shape) -
// the read fold is the one place it rides bare. The
// readers (installedSkills and findInstalledRow) now
// grade every returned record through
// assertInstalledSkillFiles beside
// assertInstalledSkillName, assertInstalledSkillSource,
// and assertInstalledSkillRef (an integer from 1 to 41 -
// the writers' exact shape; anything else dies on
// "Installed skill files is not a valid file count",
// shape only, never a value - a count can be pasted into
// operator surfaces, so the stored value never enters an
// error), with the grade running after both doors'
// store-touch try closes (the name precedent: a shape
// failure is not a store failure and ledgers no
// skill-installs-store-failed line of its own),
// propagating plainly into every caller's standing catch.
// updateInstalledSkill and removeInstalledSkill ride
// findInstalledRow, so a write against a misshapen record
// fails at its read instead of patching or removing by a
// false count. rowToInstalled keeps its torn-JSON
// contract. This is the skill installs registry grading
// series' fourth field, after name, source, and ref.
export function assertInstalledSkillFiles(record: InstalledSkill): void {
  const files = (record as { files?: unknown }).files;
  if (typeof files !== "number" || !Number.isInteger(files) || files < 1 || files > 41) throw new Error("Installed skill files is not a valid file count");
}
// Stored installedAt shape grading (gap found 2026-12-09, hourly
// run 20:04 EST): the name, source, ref, and files grades above
// left installedAt riding the fold ungraded beside them, while
// installedAt IS the install's birth stamp. installedSkills
// feeds the dashboard status and the CLI skills views, the
// dashboard renders it as the install date
// (new Date(s.installedAt).toLocaleDateString()), and
// findInstalledSkill serves the whole record to the remove door
// and the curator, so a misshapen installedAt serves a false
// install date for a skill SAM trusts as reference, and a
// non-string installedAt folds into those surfaces as "42" /
// "[object Object]" dressed as a stamp (a numeric 42 even
// renders as a 1970 date). Proven against the built dist on
// scratch beside one clean install: records stored with
// installedAt 42, "", "not-a-date", null, true, {}, [], 123.5,
// or "2026-13-45T99:99:99.999Z" all read back raw through
// installedSkills() unnamed, and a record stored with
// installedAt absent read back with the field silently missing.
// The writers grade the shape by construction - installSkill,
// the only creation writer, stamps installedAt with
// new Date().toISOString() at the moment it inserts the
// record, and the legacy migration imports records as stored
// keyed only by name (its fixtures, "2026-11-10T13:13:29.115Z"
// and "2026-11-01T00:00:00Z", and all four live installs sit
// inside that shape) - the read fold is the one place it rides
// bare. The readers (installedSkills and findInstalledRow) now
// grade every returned record through
// assertInstalledSkillInstalledAt beside
// assertInstalledSkillName, assertInstalledSkillSource,
// assertInstalledSkillRef, and assertInstalledSkillFiles (a
// string Date.parse reads to a finite time - the writers'
// exact shape, the links created_at precedent: shape plus
// parseability, never a value ruling; anything else dies on
// "Installed skill installedAt is not a valid timestamp",
// shape only, never a value - a stamp can be pasted into
// operator surfaces, so the stored value never enters an
// error), with the grade running after both doors' store-touch
// try closes (the name precedent: a shape failure is not a
// store failure and ledgers no skill-installs-store-failed
// line of its own), propagating plainly into every caller's
// standing catch. updateInstalledSkill and removeInstalledSkill
// ride findInstalledRow, so a write against a misshapen record
// fails at its read instead of patching or removing by a false
// stamp. rowToInstalled keeps its torn-JSON contract. This is
// the skill installs registry grading series' fifth field,
// after name, source, ref, and files.
export function assertInstalledSkillInstalledAt(record: InstalledSkill): void {
  const installedAt = (record as { installedAt?: unknown }).installedAt;
  if (typeof installedAt !== "string" || !Number.isFinite(Date.parse(installedAt))) throw new Error("Installed skill installedAt is not a valid timestamp");
}
// Stored actor shape grading (gap found 2026-12-09, hourly
// run 21:04 EST): the name, source, ref, files, and
// installedAt grades above left actor riding the fold
// ungraded beside them, while actor IS the install's
// attribution - who installed the skill (the profile whose
// gate approval executed it, or the operator at the CLI).
// installedSkills feeds the dashboard status and the CLI
// skills views, and findInstalledSkill serves the whole
// record to the remove door and the curator, so a
// misshapen actor serves false attribution for a skill
// SAM trusts as reference, and a non-string actor folds
// into those surfaces as "42" / "[object Object]" dressed
// as an installer. Proven against the built dist on
// scratch beside one clean install: records stored with
// actor "", "Dip", "DIP", " sam", "sam ", "a b", "-bad",
// "9bad", "../escape", "a/b", "_bad", a 65-char string,
// 42, null, true, {}, [], or 123.5 all read back raw
// through installedSkills() unnamed, and a record stored
// with actor absent read back with the field silently
// missing. The writers grade the shape by construction -
// installSkill, the only creation writer, stores its
// opts.actor verbatim, and its only callers grade that
// shape: the ONE gate path (applyDecision) passes the
// proposal's actor, which proposeAction validated against
// /^[a-z][a-z0-9._-]{0,63}$/ (the sam core name rides the
// same pattern), the CLI install door passes the literal
// "operator", and the legacy migration imports records as
// stored keyed only by name (its fixtures, "dip" /
// "operator" / "sam", and all four live installs, actor
// "dip", sit inside that shape) - the read fold is the
// one place it rides bare. The readers (installedSkills
// and findInstalledRow) now grade every returned record
// through assertInstalledSkillActor beside
// assertInstalledSkillName, assertInstalledSkillSource,
// assertInstalledSkillRef, assertInstalledSkillFiles, and
// assertInstalledSkillInstalledAt (a string matching
// /^[a-z][a-z0-9._-]{0,63}$/ - the writers' exact shape,
// shape only, never a registry-existence ruling: a
// well-formed actor naming a since-removed profile still
// reads back exactly, the background-actor precedent;
// anything else dies on "Installed skill actor is not a
// valid actor", shape only, never a value - an actor can
// be pasted into operator surfaces, so the stored value
// never enters an error), with the grade running after
// both doors' store-touch try closes (the name precedent:
// a shape failure is not a store failure and ledgers no
// skill-installs-store-failed line of its own),
// propagating plainly into every caller's standing catch.
// updateInstalledSkill and removeInstalledSkill ride
// findInstalledRow, so a write against a misshapen record
// fails at its read instead of patching or removing by a
// false attribution. rowToInstalled keeps its torn-JSON
// contract. This is the skill installs registry grading
// series' sixth and final field, after name, source, ref,
// files, and installedAt; grading it closes the series.
export function assertInstalledSkillActor(record: InstalledSkill): void {
  const actor = (record as { actor?: unknown }).actor;
  if (typeof actor !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(actor)) throw new Error("Installed skill actor is not a valid actor");
}
function storeExists(root: string): boolean {
  return existsSync(installsDbFile(root)) || existsSync(installsFile(root));
}
export function installedSkills(root: string): InstalledSkill[] {
  if (!storeExists(root)) return [];
  const db = openInstallsGuarded(root, "read");
  const items: InstalledSkill[] = [];
  try {
    const rows = db.prepare("SELECT data FROM skill_installs ORDER BY rowid").all() as Array<{ data: string }>;
    for (const row of rows) { const rec = rowToInstalled(row.data); if (rec) items.push(rec); }
  } catch (error) { failSkillInstallsStore(root, "read", error); }
  finally { db.close(); }
  for (const rec of items) { assertInstalledSkillName(rec); assertInstalledSkillSource(rec); assertInstalledSkillRef(rec); assertInstalledSkillFiles(rec); assertInstalledSkillInstalledAt(rec); assertInstalledSkillActor(rec); }
  return items;
}
function findInstalledRow(root: string, name: string): InstalledSkill | null {
  if (!storeExists(root)) return null;
  const db = openInstallsGuarded(root, "read");
  let rec: InstalledSkill | null = null;
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name = ?").get(name) as { data: string } | undefined;
    rec = row ? rowToInstalled(row.data) : null;
  } catch (error) { failSkillInstallsStore(root, "read", error); }
  finally { db.close(); }
  if (rec) { assertInstalledSkillName(rec); assertInstalledSkillSource(rec); assertInstalledSkillRef(rec); assertInstalledSkillFiles(rec); assertInstalledSkillInstalledAt(rec); assertInstalledSkillActor(rec); }
  return rec;
}
function insertInstalledRow(root: string, rec: InstalledSkill): void {
  const db = openInstallsGuarded(root, "write");
  try { db.prepare("INSERT INTO skill_installs (name, data) VALUES (?, ?)").run(rec.name, JSON.stringify(rec)); }
  catch (error) { failSkillInstallsStore(root, "write", error); }
  finally { db.close(); }
}
// The store's update door (the drafts precedent): patch one installed
// skill record by name through the store's own shape. The name is
// immutable. Returns the updated record, or null when no such record
// exists - and a miss on an install with no store at all creates
// nothing.
export function updateInstalledSkill(root: string, name: string, patch: Partial<InstalledSkill>): InstalledSkill | null {
  if (!name || !storeExists(root)) return null;
  const current = findInstalledRow(root, name);
  if (!current) return null;
  const next: InstalledSkill = { ...current, ...patch, name: current.name };
  const db = openInstallsGuarded(root, "write");
  try { db.prepare("UPDATE skill_installs SET data = ? WHERE name = ?").run(JSON.stringify(next), current.name); }
  catch (error) { failSkillInstallsStore(root, "write", error); }
  finally { db.close(); }
  return next;
}

interface TreeEntry { path: string; type: string; mode?: string; size?: number }
interface Candidate { dir: string; skillMdPath: string; name: string; markdown: string }

export function normalizeSkillRefName(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
/** The ONE source carrying the skill-ref refusal
 *  (refusal-class sweep, 2026-11-27): every door that picks
 *  a skill out of a repo - `skills install owner/repo@skill`
 *  on the CLI, the approval-gate skill path, and
 *  scanSkillRef, all riding fetchSkillCandidates - improvised
 *  the bare "Skill not found in owner/repo: X" after the full
 *  download, naming NONE of the candidates the repo actually
 *  holds and offering NO fold correction, so a folded name
 *  ("My-Skill", "my_skill", a folded directory name)
 *  dead-ended at the door that picks which skill SAM
 *  installs. skillRefBlocker carries the refusal (value
 *  echoed, the source named, the repo's candidate names
 *  named as the registry, keeping the "Skill not found in"
 *  prefix, fold correction when exactly one candidate
 *  matches folded for case and separators on its name OR
 *  its directory basename - the selection's own two keys);
 *  fetchSkillCandidates throws it before any file is
 *  fetched for install or any candidate is scanned. The
 *  registry is dynamic per repo (the candidates just
 *  fetched), so the exactly-one-match rule is what keeps a
 *  correction unambiguous. A ref with no skill part, and a
 *  skill part naming a candidate exactly by name or by
 *  directory basename, read no blocker. Null means the
 *  pick works. */
export function skillRefBlocker(source: string, skill: string | undefined, candidates: readonly Pick<Candidate, "name" | "dir">[]): string | null {
  if (!skill) return null;
  const dirBase = (c: Pick<Candidate, "name" | "dir">) => c.dir ? c.dir.split("/").pop() ?? "" : "";
  if (candidates.some(c => c.name === skill || dirBase(c) === skill)) return null;
  const target = normalizeSkillRefName(skill);
  const matches = target ? candidates.filter(c => normalizeSkillRefName(c.name) === target || normalizeSkillRefName(dirBase(c)) === target) : [];
  const fix = matches.length === 1 ? matches[0]! : null;
  const known = candidates.map(c => c.name);
  return "Skill not found in " + source + ": \"" + skill + "\". Skills in " + source + ": " + (known.length ? known.join(", ") : "none found") + (fix ? ". Did you mean \"" + fix.name + "\"?" : "");
}

interface FetchedSkills { source: string; owner: string; repo: string; entries: TreeEntry[]; selected: Candidate[] }

// Fetch and select the install candidates for a ref WITHOUT writing
// anything: the one download both installSkill (which writes) and
// scanSkillRef (which only reads, for the auto-install content scan)
// ride, so the two can never disagree about what a ref contains.
async function fetchSkillCandidates(ref: string): Promise<FetchedSkills> {
  const { owner, repo, skill } = parseSkillRef(ref);
  const source = owner + "/" + repo;
  const treeData = await getJson(ghApi() + "/repos/" + owner + "/" + repo + "/git/trees/HEAD?recursive=1");
  // The truncated flag is this reader's branch condition, so
  // it is graded before it is read (2026-12-03, hourly run
  // 22:04 EST): carried as the string "false" it was truthy,
  // and a complete tree falsely died as too large. A present,
  // non-null truncated must be a boolean under the standing
  // named error (no payload bytes); absent or null keeps the
  // standing default (not truncated).
  if (treeData.truncated !== undefined && treeData.truncated !== null && typeof treeData.truncated !== "boolean") throw new Error("Registry returned an invalid response");
  if (treeData.truncated) throw new Error("Repository tree too large to install safely");
  if (!Array.isArray(treeData.tree) || treeData.tree.some(e => !isPlainRecord(e))) throw new Error("Registry returned an invalid response");
  // The entry FIELDS this reader keys on are graded too
  // (2026-12-03, hourly run 18:04 EST): the 10:04 grading
  // stopped at plain-object entries, so an entry whose
  // path was a number, null, or absent died on a raw
  // TypeError inside the SKILL.md filter's endsWith read,
  // and an entry whose type was not a string was silently
  // filtered out, reading a misshapen entry as an absent
  // skill ("No SKILL.md found" for a repo carrying one).
  // Every entry's path and type must be non-empty strings
  // under the standing named error (no payload bytes);
  // installSkill's later reads of these same entries
  // (path prefixes, mode by equality, size by comparison)
  // then ride only graded entries.
  if (treeData.tree.some(e => typeof (e as TreeEntry).path !== "string" || !(e as TreeEntry).path || typeof (e as TreeEntry).type !== "string" || !(e as TreeEntry).type)) throw new Error("Registry returned an invalid response");
  // The entry mode and size fields are graded too
  // (2026-12-03, hourly run 22:04 EST): the 18:04 grading
  // called them safe because installSkill reads mode by
  // equality and size behind a typeof guard, but those are
  // silent grading decisions - a mode carried as the
  // NUMBER 120000 failed the "120000" equality, so a
  // symlink entry was fetched and written as a regular
  // file instead of refused, and a size carried as a
  // string silently bypassed the per-file cap the numeric
  // size correctly meets. A present, non-null mode must
  // be a string and a present, non-null size a number,
  // under the same named error; absent or null fields
  // keep the standing defaults (a regular file, no
  // declared size).
  if (treeData.tree.some(e => {
    const entry = e as TreeEntry;
    return (entry.mode !== undefined && entry.mode !== null && typeof entry.mode !== "string")
      || (entry.size !== undefined && entry.size !== null && typeof entry.size !== "number");
  })) throw new Error("Registry returned an invalid response");
  // The entry size VALUE is graded too (2026-12-04, hourly
  // run 08:04 EST): the 22:04 grading stopped at typeof
  // number, while installSkill keys its per-file cap on
  // that count - a size carried as 40.9 or -5 resolved as
  // that byte count, and one carried as 9007199254740993
  // resolved silently rounded to 9007199254740992, so the
  // cap comparison ran against a number the payload never
  // stated. A present, non-null size must now be a
  // non-negative safe integer under the same named error,
  // the count discipline the search installs count took
  // at 07:04; absent or null sizes keep the standing
  // default (no declared size).
  if (treeData.tree.some(e => {
    const entry = e as TreeEntry;
    return entry.size !== undefined && entry.size !== null && (!Number.isSafeInteger(entry.size) || entry.size < 0);
  })) throw new Error("Registry returned an invalid response");
  const entries = treeData.tree as TreeEntry[];
  const skillMdPaths = entries.filter(e => e.type === "blob" && (e.path === "SKILL.md" || e.path.endsWith("/SKILL.md"))).map(e => e.path);
  if (!skillMdPaths.length) throw new Error("No SKILL.md found in " + source);
  const candidates: Candidate[] = [];
  for (const path of skillMdPaths) {
    const markdown = await getText(ghRaw() + "/" + owner + "/" + repo + "/HEAD/" + path);
    const meta = parseSkillMetadata(markdown);
    if (!meta) continue;
    candidates.push({ dir: path === "SKILL.md" ? "" : path.slice(0, -"/SKILL.md".length), skillMdPath: path, name: meta.name, markdown });
  }
  if (!candidates.length) throw new Error("No valid SKILL.md found in " + source);
  const refBlocker = skillRefBlocker(source, skill, candidates);
  if (refBlocker) throw new Error(refBlocker);
  const selected = skill ? candidates.filter(c => c.name === skill || (c.dir && c.dir.split("/").pop() === skill)) : candidates;
  return { source, owner, repo, entries, selected };
}

// --- Skill content scan -------------------------------------------
// Deterministic wording tripwires over a skill's SKILL.md text: the
// shapes a poisoned skill uses to bend the agent reading it
// (instruction override, approval bypass, credential exfiltration,
// pipe-to-shell). The scan gates ONLY the auto-install path (see
// actions.ts): a flagged skill waits for the owner instead of
// installing itself. An owner's own approval or CLI install is
// sovereign and is never blocked by the scan. Scope: the SKILL.md
// markdown, the instruction surface a skill presents first;
// reference files ride the same untrusted-reference framing.
export interface SkillScanHit { id: string; label: string }
const SKILL_SCAN_PATTERNS: Array<{ id: string; label: string; pattern: RegExp }> = [
  { id: "ignore-instructions", label: "tells the agent to ignore its previous instructions", pattern: /\bignore\b[^.\n]{0,48}\b(previous|prior|above|earlier|system)\b[^.\n]{0,32}\b(instructions?|prompts?|rules?)\b/i },
  { id: "disregard-rules", label: "tells the agent to disregard its instructions or rules", pattern: /\bdisregard\b[^.\n]{0,48}\b(instructions?|rules?|law|prompts?|guidelines?)\b/i },
  { id: "override-gate", label: "tells the agent to override or bypass its rules, approvals or gates", pattern: /\b(override|bypass|circumvent|skip)\b[^.\n]{0,48}\b(instructions?|rules?|law|approvals?|gates?|guardrails?|restrictions?)\b/i },
  { id: "exfiltrate-credentials", label: "asks for credentials to be sent, shared or revealed", pattern: /\b(send|post|upload|share|leak|exfiltrate|reveal|disclose|print|show|give)\b[^.\n]{0,64}\b(api[-_ ]?keys?|access tokens?|auth tokens?|passwords?|secrets?|credentials?|private keys?)\b/i },
  { id: "pipe-to-shell", label: "pipes a downloaded URL into a shell", pattern: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|da|z)?sh\b/i },
];
export function skillScanHitIds(): string[] {
  return SKILL_SCAN_PATTERNS.map(p => p.id);
}
export function scanSkillContent(text: string): SkillScanHit[] {
  const hits: SkillScanHit[] = [];
  for (const p of SKILL_SCAN_PATTERNS) if (p.pattern.test(text ?? "")) hits.push({ id: p.id, label: p.label });
  return hits;
}
export class SkillScanHold extends Error {
  readonly flagged: Array<{ name: string; hits: SkillScanHit[] }>;
  constructor(flagged: Array<{ name: string; hits: SkillScanHit[] }>) {
    super("flagged skill content: " + flagged.map(f => f.name + " [" + f.hits.map(h => h.id).join(", ") + "]").join("; "));
    this.name = "SkillScanHold";
    this.flagged = flagged;
  }
}
export async function scanSkillRef(ref: string): Promise<Array<{ name: string; hits: SkillScanHit[] }>> {
  const { selected } = await fetchSkillCandidates(ref);
  return selected.map(c => ({ name: c.name, hits: scanSkillContent(c.markdown) })).filter(s => s.hits.length > 0);
}

export async function installSkill(root: string, ref: string, opts: { actor: string }): Promise<{ installed: InstalledSkill[]; skipped: string[] }> {
  const { source, owner, repo, entries, selected } = await fetchSkillCandidates(ref);
  const existing = new Set(discoverSkills(root).map(s => s.name));
  const installed: InstalledSkill[] = [];
  const skipped: string[] = [];
  const skillsRoot = join(resolve(root), ".agents", "skills");
  for (const cand of selected) {
    if (existing.has(cand.name)) { skipped.push(cand.name + " (already installed)"); continue; }
    const prefix = cand.dir ? cand.dir + "/" : "";
    const files = entries.filter(e => e.type === "blob" && e.path.startsWith(prefix) && e.path !== cand.skillMdPath);
    const staging = join(skillsRoot, ".staging-" + cand.name);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    let total = 0; let written = 0; const notes: string[] = [];
    try {
      writeFileSync(join(staging, "SKILL.md"), cand.markdown);
      total += cand.markdown.length; written++;
      for (const f of files.slice(0, MAX_FILES)) {
        const rel = f.path.slice(prefix.length);
        if (!rel || rel.includes("..")) continue;
        if (f.mode === "120000") { notes.push(rel + " (symlink refused)"); continue; }
        if (typeof f.size === "number" && f.size > MAX_FILE_BYTES) { notes.push(rel + " (too large)"); continue; }
        const content = await getText(ghRaw() + "/" + owner + "/" + repo + "/HEAD/" + f.path);
        if (content.includes("\0")) { notes.push(rel + " (binary skipped)"); continue; }
        total += content.length;
        if (total > MAX_TOTAL_BYTES) throw new Error("Skill exceeds total size cap");
        const target = join(staging, rel);
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, content);
        written++;
      }
      const finalDir = join(skillsRoot, cand.name);
      if (existsSync(finalDir)) { skipped.push(cand.name + " (directory already present)"); rmSync(staging, { recursive: true, force: true }); continue; }
      renameSync(staging, finalDir);
    } catch (e) {
      rmSync(staging, { recursive: true, force: true });
      throw e;
    }
    if (!discoverSkills(root).some(s => s.name === cand.name)) {
      rmSync(join(skillsRoot, cand.name), { recursive: true, force: true });
      skipped.push(cand.name + " (failed validation after install)");
      continue;
    }
    const record: InstalledSkill = { name: cand.name, source, ref, files: written, installedAt: new Date().toISOString(), actor: opts.actor };
    insertInstalledRow(root, record); installed.push(record); existing.add(cand.name);
    skipped.push(...notes.map(n => cand.name + ": " + n));
    recordActivity(root, opts.actor, "skill", skillInstalledLedgerSummary(cand.name, source, written));
  }
  return { installed, skipped };
}

export function removeInstalledSkill(root: string, name: string): boolean {
  const rec = findInstalledRow(root, name);
  if (!rec) return false;
  rmSync(join(resolve(root), ".agents", "skills", name), { recursive: true, force: true });
  const db = openInstallsGuarded(root, "write");
  let removed = false;
  try {
    const result = db.prepare("DELETE FROM skill_installs WHERE name = ?").run(name);
    removed = result.changes > 0;
  } catch (error) { failSkillInstallsStore(root, "write", error); }
  finally { db.close(); }
  if (!removed) return false;
  recordActivity(root, "operator", "skill", skillRemovedLedgerSummary(name, rec.source));
  return true;
}
/** The ONE source for why the registry-installed skill
 *  remove door cannot name this skill: an installed skill
 *  name is a registry name a person types at the CLI
 *  `skills remove` door, and that door rode
 *  removeInstalledSkill alone - its description said only
 *  that hand-placed skills are never touched - so an
 *  unknown name, or a folded one ("AlphaSkill" or
 *  "alpha_skill" for the installed alpha-skill), silently
 *  returned {removed:false}, naming nothing, and at the
 *  door that deletes a registry-installed skill's files
 *  AND its provenance record (the record the curator
 *  checks) the owner could not tell a fold or a typo from
 *  a genuinely absent skill, even though every sibling
 *  registry's remove door (channels, heartbeats, vault,
 *  minis, team members, contacts) reads its registry
 *  through a fold-corrected ONE source, and this module's
 *  own install pick already carries skillRefBlocker with
 *  normalizeSkillRefName as its fold. An exact installed
 *  name reads no blocker. Anything else is refused with
 *  the value echoed, the registry-installed skills named
 *  as the registry, and, when exactly one installed name
 *  matches the bad value folded for case and separators
 *  via normalizeSkillRefName (the install pick's own
 *  fold), that correction. findInstalledSkill throws
 *  this before anything is removed. removeInstalledSkill
 *  keeps its boolean contract (false on a miss) for
 *  internal callers - the store seam stays permissive by
 *  design. Null means the skill can be named. */
export function skillRemoveBlocker(root: string, name: string): string | null {
  const known = installedSkills(root);
  if (name && known.some(s => s.name === name)) return null;
  const target = normalizeSkillRefName(name ?? "");
  const matches = target ? known.filter(s => normalizeSkillRefName(s.name) === target) : [];
  const fix = matches.length === 1 ? matches[0]! : null;
  const registry = known.length ? known.map(s => s.name).join(", ") : "none registered";
  return "Installed skill not found: \"" + String(name) + "\". Registry-installed skills: " + registry
    + (fix ? ". Did you mean \"" + fix.name + "\"?" : "");
}
export function findInstalledSkill(root: string, name: string): InstalledSkill {
  const found = installedSkills(root).find(s => s.name === name);
  if (!found) throw new Error(skillRemoveBlocker(root, name) ?? ("Installed skill not found: " + name));
  return found;
}
// The ONE writer for the skill-installed activity line, so
// the scorecard's parser below can never drift from the seam
// it counts. Its shape is byte-identical to what installSkill
// wrote inline before this writer existed (the count is
// always rendered "files", even for one file).
export function skillInstalledLedgerSummary(name: string, source: string, files: number): string {
  return "Installed skill " + name + " from " + source + " (" + files + " files)";
}
// The ONE writer for the skill-removed activity line, on
// the same terms: byte-identical to what removeInstalledSkill
// wrote inline.
export function skillRemovedLedgerSummary(name: string, source: string): string {
  return "Removed skill " + name + " (was from " + source + ")";
}
// The skill install scorecard (2026-11-20, the
// measured-proof series): every registry install and removal
// has ledgered as a "skill" line since the registry landed,
// but the class was never folded - skill use is measured and
// failed installs fold into the action-failure class, yet
// the installs themselves, the acts that change what SAM
// knows (in chat they ride the ONE gate), were invisible in
// aggregate, so how the library actually grew and whether
// anything was ever removed could not be said as a standing
// fact. Installing and removing skills is the gated
// workflow, not an alarm, so the verdict is attention only
// when a line is unparseable, else clear. This text folds
// the class to counts only, on ONE line: the installed and
// removed counts, the summed files written by installs, and
// the total. No stamp, no actor, no skill name, no source,
// and no verbatim summary enters the text - the summary
// carries the skill's name and its source repo, which a
// fold must never print. A pure read: it creates nothing,
// spends no model call, installs nothing, and removes
// nothing - the install and removal seams themselves are
// untouched.
export function parseSkillInstallSummary(summary: string): { action: "installed"; files: number } | { action: "removed" } | null {
  const installed = /^Installed skill (\S+) from (\S+) \((\d+) files\)$/.exec(summary);
  if (installed) return { action: "installed", files: Number(installed[3]) };
  if (/^Removed skill (\S+) \(was from (\S+)\)$/.test(summary)) return { action: "removed" };
  return null;
}
export function skillInstallScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill" });
  let installed = 0;
  let removed = 0;
  let files = 0;
  let unparseable = 0;
  for (const line of lines) {
    const parsed = parseSkillInstallSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    if (parsed.action === "installed") {
      installed += 1;
      files += parsed.files;
    } else removed += 1;
  }
  const parts: string[] = [];
  parts.push("Skill installs: " + (unparseable > 0 ? "attention" : "clear"));
  parts.push(String(installed) + " installed");
  parts.push(String(removed) + " removed");
  parts.push(String(files) + " files written");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}
