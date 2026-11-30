import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { ChatStore } from "./chats.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  source: string;
}

const ROOTS = [".agents/skills", "skills"] as const;
const MAX_SKILLS = 200;
const MAX_FILE_BYTES = 64 * 1024;

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

export function parseSkillMetadata(markdown: string): { name: string; description: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match || match[1].length > 8192) return;
  const values: Record<string, string> = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const entry = /^(name|description):\s*(.*?)\s*$/.exec(lines[i]);
    if (!entry) continue;
    const key = entry[1];
    const raw = entry[2];
    const block = /^([>|])[+-]?[0-9]?\s*(?:#.*)?$/.exec(raw);
    if (!block) { values[key] = raw.replace(/^(['"])(.*)\1$/, "$2"); continue; }
    // YAML block scalar (description: > or |): the value lives on the
    // following indented lines. Popular skills (agent-reach among them)
    // write descriptions this way; a single-line parser reads the
    // literal ">" and the skill becomes unmatchable. Folded joins the
    // lines of a paragraph with spaces, literal keeps the newlines;
    // chomping is a trim either way, which suits a metadata value.
    const blockLines: string[] = [];
    let indent = -1;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === "") { blockLines.push(""); continue; }
      const lineIndent = /^[ \t]*/.exec(line)![0].length;
      if (lineIndent === 0) break;
      if (indent === -1) indent = lineIndent;
      if (lineIndent < indent) break;
      blockLines.push(line.slice(indent));
    }
    i = j - 1;
    while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") blockLines.pop();
    if (block[1] === "|") {
      values[key] = blockLines.join("\n").trim();
    } else {
      const paragraphs: string[] = [];
      let current: string[] = [];
      for (const blockLine of blockLines) {
        if (blockLine === "") { if (current.length > 0) { paragraphs.push(current.join(" ")); current = []; } }
        else current.push(blockLine);
      }
      if (current.length > 0) paragraphs.push(current.join(" "));
      values[key] = paragraphs.join("\n").trim();
    }
  }
  if (!values.name || !values.description || values.name.length > 100 || values.description.length > 1000 ||
      !/^[a-z0-9][a-z0-9_-]*$/.test(values.name)) return;
  return { name: values.name, description: values.description };
}

/** Read-only project-local Agent Skills discovery. No scripts or skill instructions are executed. */
export function discoverSkills(workspace: string): SkillEntry[] {
  const base = resolve(workspace);
  if (!existsSync(base) || !lstatSync(base).isDirectory()) throw new Error("Workspace must be a directory");
  const actualBase = realpathSync(base);
  const found: SkillEntry[] = [];
  const names = new Set<string>();
  for (const folder of ROOTS) {
    const root = join(base, folder);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) continue;
    if (!inside(actualBase, realpathSync(root))) continue;
    const dirs = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const dir of dirs) {
      if (found.length >= MAX_SKILLS) return found;
      if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
      const directory = join(root, dir.name);
      if (!inside(actualBase, realpathSync(directory))) continue;
      const file = join(directory, "SKILL.md");
      if (!existsSync(file)) continue;
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) continue;
      if (!inside(actualBase, realpathSync(file))) continue;
      const parsed = parseSkillMetadata(readFileSync(file, "utf8"));
      if (!parsed || names.has(parsed.name)) continue;
      names.add(parsed.name);
      found.push({ ...parsed, path: relative(base, file), source: folder });
    }
  }
  return found;
}

// The skill-name gate for the skill doors (refusal-class
// sweep, 2026-11-26): every other naming door reads its
// registry through a ONE source in its owning module before
// acting, but the installed-skill name was refused by
// findSkill with the bare "Skill not found: X" - no registry
// named, no fold correction - and every door riding it (CLI
// skills show / read, the chat skill tools) inherited the
// dead end, while readSkill refused a folded name on its
// format check and cleanAllowlistNames listed the registry
// with no correction. skillNameBlocker is now the ONE
// source carrying the refusal text (keeping the "Skill not
// found" prefix its readers match): an exact installed name
// reads no blocker; anything else is refused with the
// installed skills listed and a fold correction when
// exactly one matches folded for case and separators.
// discoverSkills and searchSkills stay permissive by
// design - only the naming doors' refusal shape changes.
export function normalizeSkillName(value: string): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function skillNameBlocker(workspace: string, name: string): string | null {
  const known = discoverSkills(workspace).map(s => s.name);
  if (known.includes(name)) return null;
  const target = normalizeSkillName(name ?? "");
  const matches = target ? known.filter(n => normalizeSkillName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Skill not found: \"" + name + "\". Installed skills: " + (known.length ? known.join(", ") : "none installed") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

function skillFoldCorrection(known: string[], value: string): string | null {
  const target = normalizeSkillName(value ?? "");
  const matches = target ? known.filter(n => normalizeSkillName(n) === target) : [];
  return matches.length === 1 ? matches[0] : null;
}

export function findSkill(workspace: string, name: string): SkillEntry {
  const skill = discoverSkills(workspace).find(item => item.name === name);
  if (!skill) throw new Error(skillNameBlocker(workspace, name)!);
  return skill;
}

/** Search installed skill metadata without loading or executing skill instructions. */
export function searchSkills(workspace: string, query: string): SkillEntry[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0 || terms.length > 12 || query.length > 200) throw new Error("Skill search requires 1 to 12 terms (max 200 characters)");
  return discoverSkills(workspace).filter(skill => {
    const haystack = (skill.name + " " + skill.description).toLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}

// Per-profile skill allowlists (Plan Phase C item 3): the installed library
// is global, but what a profile may USE is scoped. .sam/skill-allowlists.json
// maps a profile to the skill names it may hold; a profile with NO entry is
// unrestricted (the pre-allowlist behavior, so existing installs change
// nothing until the owner sets one), and an entry - even an empty one -
// means the profile sees, catalogues, and reads only the named skills.
// Enforcement lives at the reader (skillsForProfile / readSkillForProfile),
// which every chat surface rides, so no surface can leak around the list.
// The operator/CLI surfaces (skills list/read) stay global on purpose: the
// owner manages the whole library; profiles live inside their list.
function allowlistPath(workspace: string): string { return join(resolve(workspace), ".sam", "skill-allowlists.json"); }
function allowlistsDbFile(workspace: string): string { return join(resolve(workspace), ".sam", "skill-allowlists.db"); }
const profilePattern = /^[a-z][a-z0-9._-]{0,63}$/;
// State convergence (UNIFICATION item 4, eighteenth store): the skill
// allowlist registry is SQLite (.sam/skill-allowlists.db, the
// contacts/bindings pattern), one row per profile keyed by profile
// holding that profile's names JSON, rowid order = the old object
// order. The old skill-allowlists.json was rewritten whole on every
// set and clear, and its writers (the CLI) ran beside skillAllowlist
// readers on every turn's skill catalog and the dashboard status
// build, so two writers holding the same snapshot silently lost the
// second one's change - fence-shaped here: a profile just fenced to
// a smaller playbook set could revert to unrestricted under a
// concurrent save. Here each mutation is a single-row INSERT/UPDATE
// or DELETE, and connections carry a busy_timeout so a writer waits
// out a peer's transaction instead of dying on "database is locked".
// First open imports a legacy skill-allowlists.json entry by entry
// and renames it skill-allowlists.json.migrated - imported, never
// deleted; a malformed file or a non-object payload imports nothing
// and is left in place (the migrated shape reads it as no
// allowlists - every profile unrestricted, the pre-allowlist
// behavior - instead of throwing "Invalid skill allowlists store",
// the channels/minis precedent). A pure read on an install with
// neither file creates nothing. The P9 backup snapshots every
// .sam/*.db generically, so the migrated store is carried with no
// backup change.
// Skill allowlists store failure visibility (gap found
// 2026-11-16, hourly run 00:04): the store above is the
// per-profile skill FENCE - a profile with no entry is
// unrestricted, an entry fences its catalog and skill
// reads - and every touch opened it raw: skillAllowlists
// rides status.ts (dashboard status, CLI overview) and
// self-audit, skillAllowlist rides every chat turn's
// catalog and skill reads on both loops plus the CLI
// skills verbs, and setSkillAllowlist /
// updateSkillAllowlist are the owner's only fence-setting
// doors. A dead skill-allowlists.db threw into whichever
// catch wrapped the call with the seam unnamed, and no
// skill-allowlists-store-failed kind existed, so the
// class was uncountable, and any reader folding a dead
// store as "no allowlists" would silently UNRESTRICT
// every fenced profile dressed as the pre-allowlist
// behavior - the exact widening this store exists to
// prevent. Now the store's touches own their failure
// (the skill-authors precedent, helpers in this module):
// a failed touch ledgers ONE
// skill-allowlists-store-failed line (phase read for
// skillAllowlists / skillAllowlist, write for
// setSkillAllowlist / updateSkillAllowlist mutations;
// actor sam; the verbatim reason collapsed and capped;
// never any allowlist record - profile names and skill
// lists are fence data, not failure data), tags the
// error, and rethrows exactly, so every caller's handling
// is unchanged and reads still fail closed. A touch
// already ledgered by an inner door keeps its one line
// and gains no second (updateSkillAllowlist's existence
// read rides skillAllowlist). Validation errors (Invalid
// profile, Unknown skill(s)) are not store failures and
// ledger nothing. The exists check stays outside the
// seam: an absent store still reads as no allowlists
// with no line and creates nothing, and torn row
// payloads still parse forgiving - only the store touch
// is guarded.
export type SkillAllowlistsStorePhase = "read" | "write";

export function skillAllowlistsStoreFailureSummary(phase: SkillAllowlistsStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Skill allowlists store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a skill-allowlists-store-failed line carries (census sprint
 * 2026-11-17): recordSkillAllowlistsStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function skillAllowlistsStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordSkillAllowlistsStoreFailure(root: string, phase: SkillAllowlistsStorePhase, error: unknown): void {
  const reason = skillAllowlistsStoreFailureReason(error);
  recordActivity(root, "sam", "skill-allowlists-store-failed", skillAllowlistsStoreFailureSummary(phase, reason));
}

function tagSkillAllowlistsStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { skillAllowlistsStoreLedgered?: boolean }).skillAllowlistsStoreLedgered = true;
  }
}

export function isSkillAllowlistsStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { skillAllowlistsStoreLedgered?: boolean }).skillAllowlistsStoreLedgered === true;
}

function failSkillAllowlistsStore(root: string, phase: SkillAllowlistsStorePhase, error: unknown): never {
  if (!isSkillAllowlistsStoreLedgered(error)) recordSkillAllowlistsStoreFailure(root, phase, error);
  tagSkillAllowlistsStoreLedgered(error);
  throw error;
}

function openAllowlistsGuarded(workspace: string, phase: SkillAllowlistsStorePhase): Database.Database {
  try { return openAllowlistsStore(workspace); }
  catch (error) { failSkillAllowlistsStore(workspace, phase, error); }
}
function openAllowlistsStore(workspace: string): Database.Database {
  const dir = join(resolve(workspace), ".sam");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("Unsafe SAM state directory");
  const db = openDatabase(allowlistsDbFile(workspace));
  db.exec("CREATE TABLE IF NOT EXISTS skill_allowlists (profile TEXT PRIMARY KEY, data TEXT NOT NULL)");
  migrateLegacyAllowlists(db, workspace);
  return db;
}
function migrateLegacyAllowlists(db: Database.Database, workspace: string): void {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM skill_allowlists").get() as { n: number };
  if (n > 0) return;
  const file = allowlistPath(workspace);
  if (!existsSync(file)) return;
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const insert = db.prepare("INSERT OR IGNORE INTO skill_allowlists (profile, data) VALUES (?, ?)");
  const importAll = db.transaction((entries: Array<[string, unknown]>) => {
    for (const [profile, names] of entries) {
      if (!profilePattern.test(profile)) continue;
      if (!Array.isArray(names) || !names.every(n => typeof n === "string")) continue;
      insert.run(profile, JSON.stringify(names));
    }
  });
  importAll(Object.entries(data as Record<string, unknown>));
  renameSync(file, file + ".migrated");
}
function rowToNames(data: string): string[] | null {
  try {
    const value: unknown = JSON.parse(data);
    return Array.isArray(value) && value.every(n => typeof n === "string") ? value as string[] : null;
  } catch { return null; }
}
function allowlistStoreExists(workspace: string): boolean {
  return existsSync(allowlistsDbFile(workspace)) || existsSync(allowlistPath(workspace));
}
export function skillAllowlists(workspace: string): Record<string, string[]> {
  if (!allowlistStoreExists(workspace)) return {};
  const db = openAllowlistsGuarded(workspace, "read");
  try {
    const rows = db.prepare("SELECT profile, data FROM skill_allowlists ORDER BY rowid").all() as Array<{ profile: string; data: string }>;
    const out: Record<string, string[]> = {};
    for (const row of rows) { const names = rowToNames(row.data); if (names) out[row.profile] = names; }
    return out;
  } catch (error) { failSkillAllowlistsStore(workspace, "read", error); }
  finally { db.close(); }
}
export function skillAllowlist(workspace: string, profile: string): string[] | null {
  if (!allowlistStoreExists(workspace)) return null;
  const db = openAllowlistsGuarded(workspace, "read");
  try {
    const row = db.prepare("SELECT data FROM skill_allowlists WHERE profile = ?").get(profile) as { data: string } | undefined;
    return row ? rowToNames(row.data) : null;
  } catch (error) { failSkillAllowlistsStore(workspace, "read", error); }
  finally { db.close(); }
}
function cleanAllowlistNames(workspace: string, names: string[]): string[] {
  const known = discoverSkills(workspace).map(s => s.name);
  const clean = [...new Set(names.map(n => n.trim()).filter(Boolean))];
  const unknown = clean.filter(n => !known.includes(n));
  if (unknown.length) {
    const fixes = unknown.map(n => skillFoldCorrection(known, n)).filter((f): f is string => f !== null);
    throw new Error("Unknown skill(s): " + unknown.join(", ") + ". Installed skills: " + (known.length ? known.join(", ") : "(none)") + (fixes.length ? ". Did you mean " + fixes.map(f => "\"" + f + "\"").join(", ") + "?" : ""));
  }
  return clean;
}
// Skill allowlist history (gap found 2026-11-21, hourly run
// 20:04 EST): setSkillAllowlist ledgers "skill-allowlist"
// lines, but the shapes were inline strings with no writer, no
// parser, and no fold, so how many profiles were ever fenced
// or unfenced over an install's life was invisible in
// aggregate; the allowlists store holds only CURRENT fences
// (one row per profile, overwritten in place), so a cleared
// fence leaves no surface but these lines (the
// provider-registry precedent). These are the ONE writers for
// both shapes (byte-identical to the inline shapes they
// replace; the setSkillAllowlist seams ride them), the
// parsers, and the history scorecard. Sets and clears are
// owner acts, not failures, so the verdict is attention only
// when a line is unparseable, else clear. The scorecard text
// is a script job's stdout and is P3-diffed on its facts, so
// it is ONE line carrying counts only: no stamp, no actor, no
// profile name, no skill name, and no verbatim summary. The
// scorecard path is a pure read - it creates nothing, sets
// nothing, clears nothing, and opens no store.
export function skillAllowlistSetLedgerSummary(profile: string, names: string[]): string {
  return "Skill allowlist set for profile " + profile + ": " + (names.length ? names.join(", ") : "(none - no skills)");
}

export function skillAllowlistClearedLedgerSummary(profile: string): string {
  return "Skill allowlist cleared for profile " + profile + " (unrestricted)";
}

export function parseSkillAllowlistSetSummary(summary: string): { profile: string; names: string[] } | null {
  const m = /^Skill allowlist set for profile (\S+): (.+)$/.exec(summary);
  if (!m) return null;
  const tail = m[2] ?? "";
  if (tail === "(none - no skills)") return { profile: m[1] ?? "", names: [] };
  const names = tail.split(", ");
  if (names.some(n => !/^[a-z0-9][a-z0-9_-]*$/i.test(n))) return null;
  return { profile: m[1] ?? "", names };
}

export function parseSkillAllowlistClearedSummary(summary: string): { profile: string } | null {
  const m = /^Skill allowlist cleared for profile (\S+) \(unrestricted\)$/.exec(summary);
  if (!m) return null;
  return { profile: m[1] ?? "" };
}

export function skillAllowlistHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-allowlist" });
  let set = 0;
  let setWithSkills = 0;
  let setEmpty = 0;
  let cleared = 0;
  let unparseable = 0;
  const profiles = new Set<string>();
  for (const line of lines) {
    const parsedSet = parseSkillAllowlistSetSummary(line.summary);
    if (parsedSet) {
      set += 1;
      if (parsedSet.names.length) setWithSkills += 1; else setEmpty += 1;
      profiles.add(parsedSet.profile);
      continue;
    }
    const parsedCleared = parseSkillAllowlistClearedSummary(line.summary);
    if (parsedCleared) {
      cleared += 1;
      profiles.add(parsedCleared.profile);
      continue;
    }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Skill allowlist history: " + (unparseable > 0 ? "attention" : "clear"));
  parts.push(String(set) + " set");
  parts.push("with skills " + String(setWithSkills) + " / empty " + String(setEmpty));
  parts.push(String(cleared) + " cleared");
  parts.push(String(profiles.size) + " distinct profiles");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

// The ONE source carrying the profile refusal for the
// skill allowlist doors: an allowlist set or clear binds
// by profile, and that name is what the store row and the
// skill-allowlist ledger line carry. `skills allow` gated
// inline on the registry; `skills allow-clear` never got
// the check at all - a shape-valid phantom (or a typo)
// deleted nothing, yet the verb reported success and the
// store ledgered a cleared line under the phantom actor,
// so the operator believed a real profile's skill fence
// was lifted while the real fence stood untouched. Both
// CLI allowlist doors throw this text before setting or
// clearing anything. setSkillAllowlist itself stays
// permissive by design (a profile removed after a fence
// names it keeps its stored row, and a later store-level
// clear under that name must still be able to lift it;
// the chat-side readers name their profile by
// construction), so it is NOT gated here.
function normalizeSkillAllowlistProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
export function skillAllowlistProfileBlocker(root: string, profile: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(profile)) return null;
  const target = normalizeSkillAllowlistProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeSkillAllowlistProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in skill allowlist detail. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

/** The read door's name over the skill allowlist profile
 *  registry's ONE source: `skills allowlist <profile>` is
 *  the one allowlist door that still rode the readers
 *  raw - allow and allow-clear both refuse an unknown
 *  profile through skillAllowlistProfileBlocker, but the
 *  read door passed the raw name into skillAllowlist and
 *  skillsForProfile, whose honest answer for a profile
 *  with no allowlist row is null, which the door printed
 *  as unrestricted beside the FULL installed library as
 *  the phantom's effective set: a folded typo ("Second
 *  Shift" for "second-shift") silently read as that
 *  profile holding every installed skill, and the
 *  operator could not tell a typo from a profile that is
 *  genuinely unfenced. skillAllowlistReadBlocker is this
 *  door's name over skillAllowlistProfileBlocker (the
 *  ONE source the allow and allow-clear doors ride, so
 *  the allowlist doors can never drift): the CLI door
 *  resolves the profile FIRST and reads only a resolved
 *  name. An exact registered name (sam or a registered
 *  agent) reads no blocker, and its null allowlist then
 *  truly means unrestricted. skillAllowlist and
 *  skillsForProfile themselves stay permissive by design
 *  (the chat-side readers and the skill catalog name
 *  their profile by construction from the speaking chat,
 *  and a profile removed after a fence names it keeps its
 *  stored row readable at the store seam) - they are NOT
 *  gated here. */
export function skillAllowlistReadBlocker(root: string, profile: string): string | null {
  return skillAllowlistProfileBlocker(root, profile);
}

export function findSkillAllowlistForRead(root: string, profile: string): { profile: string; allowlist: string[] | null; effective: string[] } {
  const blocker = skillAllowlistReadBlocker(root, profile);
  if (blocker) throw new Error(blocker);
  return { profile, allowlist: skillAllowlist(root, profile), effective: skillsForProfile(root, profile).map(s => s.name) };
}

export function setSkillAllowlist(workspace: string, profile: string, names: string[] | null): string[] | null {
  if (!profilePattern.test(profile)) throw new Error("Invalid profile: " + profile);
  if (names === null) {
    if (allowlistStoreExists(workspace)) {
      const db = openAllowlistsGuarded(workspace, "write");
      try { db.prepare("DELETE FROM skill_allowlists WHERE profile = ?").run(profile); }
      catch (error) { failSkillAllowlistsStore(workspace, "write", error); }
      finally { db.close(); }
    }
    recordActivity(workspace, profile, "skill-allowlist", skillAllowlistClearedLedgerSummary(profile));
    return null;
  }
  const clean = cleanAllowlistNames(workspace, names);
  const db = openAllowlistsGuarded(workspace, "write");
  try { db.prepare("INSERT INTO skill_allowlists (profile, data) VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET data = excluded.data").run(profile, JSON.stringify(clean)); }
  catch (error) { failSkillAllowlistsStore(workspace, "write", error); }
  finally { db.close(); }
  recordActivity(workspace, profile, "skill-allowlist", skillAllowlistSetLedgerSummary(profile, clean));
  return [...clean];
}
// The store's update door (the contacts precedent): patch one
// profile's allowlist by profile through the store's own shape,
// validated exactly as setSkillAllowlist validates installed names.
// Returns the updated list, or null when no such entry exists - and
// a miss on an install with no store at all creates nothing.
export function updateSkillAllowlist(workspace: string, profile: string, names: string[]): string[] | null {
  if (!profilePattern.test(profile)) throw new Error("Invalid profile: " + profile);
  if (!allowlistStoreExists(workspace)) return null;
  if (skillAllowlist(workspace, profile) === null) return null;
  const clean = cleanAllowlistNames(workspace, names);
  const db = openAllowlistsGuarded(workspace, "write");
  try {
    const result = db.prepare("UPDATE skill_allowlists SET data = ? WHERE profile = ?").run(JSON.stringify(clean), profile);
    if (result.changes === 0) return null;
  } catch (error) { failSkillAllowlistsStore(workspace, "write", error); }
  finally { db.close(); }
  return [...clean];
}
/** The skills one profile may hold: the whole library, or its allowlist. */
export function skillsForProfile(workspace: string, profile: string): SkillEntry[] {
  const allow = skillAllowlist(workspace, profile);
  const all = discoverSkills(workspace);
  return allow === null ? all : all.filter(s => allow.includes(s.name));
}
/** readSkill fenced by the profile's allowlist: a skill outside the list
 * refuses with its real reason, exactly like a skill that is not installed,
 * so the model can report the fence instead of guessing around it. */
export function readSkillForProfile(workspace: string, profile: string, name: string): { name: string; description: string; untrusted: true; instructions: string } {
  const allow = skillAllowlist(workspace, profile);
  if (allow !== null && !allow.includes(name)) throw new Error("Skill not on profile " + profile + "'s allowlist: " + name);
  return readSkill(workspace, name);
}

/** Load a validated installed skill as untrusted reference material, never execute it. */
export function readSkill(workspace: string, name: string): { name: string; description: string; untrusted: true; instructions: string } {
  if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(name)) {
    const blocker = skillNameBlocker(workspace, name);
    if (blocker && blocker.includes("Did you mean")) throw new Error(blocker);
    throw new Error("Invalid skill name");
  }
  const skill = findSkill(workspace, name);
  const base = realpathSync(resolve(workspace));
  const path = resolve(base, skill.path);
  if (!inside(base, path)) throw new Error("Skill outside workspace");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) throw new Error("Unsafe skill file");
  if (!inside(base, realpathSync(path))) throw new Error("Skill outside workspace");
  const instructions = readFileSync(path, "utf8");
  if (instructions.includes("\\0")) throw new Error("Binary skill denied");
  if (instructions.length > 16000) throw new Error("Skill instructions exceed 16000 characters");
  return { name: skill.name, description: skill.description, untrusted: true, instructions };
}
