import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { channelNameBlocker, channels, setChannelOwners, type Channel } from "./channels.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

// Pairing-code channel auth (Plan Phase A item 3): how a person proves they
// belong on a channel's owner list without the operator hand-copying numeric
// IDs out of a candidate file. The operator issues a code on the CLI (shown
// once, only its sha256 is stored); the person sends it to the bot within the
// hour; redemption adds their sender id to the channel's ownerIds through the
// same setChannelOwners door the CLI has always used. Default-deny ordering
// is unchanged: owners are checked first, a pairing attempt second, and
// everyone else is still silently ignored (no oracle for strangers - the
// door-guard precedent). Failed attempts are counted per channel and trip a
// lockout, ledgered once per lockout like the door probes.
export const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0, 1 - nothing confusable
export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 3_600_000; // 1 hour (plan doc)
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 600_000; // 10 minutes
const LOCK_MS = 900_000; // 15 minutes
const MAX_CODE_RECORDS = 64;

interface PairingCodeRecord { id: string; channelId: string; codeHash: string; createdAt: string; expiresAt: string; usedBy?: number; usedAt?: string; retired?: boolean }
interface PairingGuard { failures: number[]; lockedUntil: string | null }
interface PairingStore { codes: PairingCodeRecord[]; guards: Record<string, PairingGuard> }

function storePath(root: string): string { return join(resolve(root), ".sam", "pairing.json"); }
function pairingDbFile(root: string): string { return join(resolve(root), ".sam", "pairing.db"); }
// State convergence (UNIFICATION item 4, eleventh store): the pairing
// store is SQLite (.sam/pairing.db, the actions/jobs pattern), one row
// per code holding the code's full JSON in rowid (issue) order plus one
// keyed row per channel guard. The old pairing.json was rewritten whole
// on every issue, every redeem attempt, and every lockout, and its
// writers are three processes (the Telegram bridge redeeming a
// stranger's attempt, the CLI issuing and redeeming on demand, and any
// dashboard-side redeem path), so two writers holding the same snapshot
// silently lost the second one's change - and here the losses are
// security-shaped: a failed attempt's count could revert and defeat
// the 5-failure lockout, a consumed code's used mark could revert and
// allow a replay, a freshly issued code could vanish under a redeem's
// save, and a lockout itself could be erased. Here each mutation is a
// single-row INSERT or UPDATE (issue's retire + insert + cap prune and
// a successful redeem's consume + guard clear each ride one
// transaction), and connections carry a busy_timeout (the F1
// cross-process lock seam) so a writer waits out a peer's transaction
// instead of dying on "database is locked". First open imports a
// legacy pairing.json (codes in order, guards by channel) and renames
// it pairing.json.migrated - imported, never deleted; a malformed file
// imports nothing and is left in place (the migrated shape reads it as
// an empty store instead of throwing, the channels precedent - the old
// reader threw, and pairingStatus rides the dashboard /api/status
// handler, so one torn write took the status payload down with it). A
// pure read on an install with neither file creates nothing, and a
// redeem refused as locked writes nothing. The P9 backup snapshots
// every .sam/*.db generically, so the migrated store is carried with
// no backup change.
function openPairingStore(root: string): Database.Database {
  const dir = join(resolve(root), ".sam");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("Unsafe SAM state directory");
  const db = openDatabase(pairingDbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS pairing_codes (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS pairing_guards (channelId TEXT PRIMARY KEY, data TEXT NOT NULL)");
  migrateLegacyPairing(db, root);
  return db;
}
function migrateLegacyPairing(db: Database.Database, root: string): void {
  const codes = db.prepare("SELECT COUNT(*) AS n FROM pairing_codes").get() as { n: number };
  const guards = db.prepare("SELECT COUNT(*) AS n FROM pairing_guards").get() as { n: number };
  if (codes.n > 0 || guards.n > 0) return;
  const file = storePath(root);
  if (!existsSync(file)) return;
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const store = value as PairingStore;
  if (!Array.isArray(store.codes) || typeof store.guards !== "object" || store.guards === null || Array.isArray(store.guards)) return;
  const insertCode = db.prepare("INSERT OR IGNORE INTO pairing_codes (id, data) VALUES (?, ?)");
  const insertGuard = db.prepare("INSERT OR IGNORE INTO pairing_guards (channelId, data) VALUES (?, ?)");
  const importAll = db.transaction((legacy: PairingStore) => {
    for (const raw of legacy.codes) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Partial<PairingCodeRecord>;
      if (typeof rec.id !== "string" || !rec.id) continue;
      insertCode.run(rec.id, JSON.stringify(rec));
    }
    for (const [channelId, guard] of Object.entries(legacy.guards)) {
      if (!guard || typeof guard !== "object") continue;
      insertGuard.run(channelId, JSON.stringify(guard));
    }
  });
  importAll(store);
  renameSync(file, file + ".migrated");
}
function storeExists(root: string): boolean {
  return existsSync(pairingDbFile(root)) || existsSync(storePath(root));
}
function rowToCode(data: string): PairingCodeRecord | null {
  try { const value: unknown = JSON.parse(data); return value && typeof value === "object" ? value as PairingCodeRecord : null; }
  catch { return null; }
}
// Pairing guard grading (gap found 2026-12-05, hourly run
// 20:04 EST): rowToGuard did not cast the stored guard, it
// REPAIRED it - a failures that was not an array folded to
// [], non-number entries dropped silently, and a non-string
// lockedUntil folded to null - while the guard IS the
// anti-brute-force record behind channel ownership (5
// failures in 10 minutes lock the channel for 15). Proven
// against the built dist in that run's research: failures
// stored as "abc" read back as no failures at all, a mixed
// list kept -5 and 1.5 raw, and a guard holding 4 recent
// failures with lockedUntil "not-a-date" was CLEARED by
// redeem itself (Date.parse NaN reads as no lock, and the
// expired-lock branch resets failures), so the fifth
// failure restarted the count at 1 instead of locking.
// The fold now grades the raw guard before repairing it:
// failures first (an array whose every entry is a
// non-negative safe integer - the stamps the redeem seam
// writes by construction), then lockedUntil (null, or a
// string Date.parse accepts). Shape only, never the
// value: guard counts are security data and never enter
// an error. The grade throws inside each seam's standing
// fail-closed handling (the answer-judge precedent), so a
// poisoned read ledgers ONE pairing-failed line and
// rethrows, and a poisoned redeem dies named BEFORE any
// mutation - the act of attempting a redeem can no
// longer clear a guard. rowToGuard keeps its torn-JSON
// contract: an unparseable row still reads as no guard,
// and only a parsed row is graded. Per-record isolation
// is impossible by the fold's own logic: pairingStatus
// folds every channel's guard into the status payload,
// so a skipped guard would read as a channel with no
// failures and no lock, the fail-open display.
export function assertPairingGuard(guard: Partial<PairingGuard>): void {
  if (!Array.isArray(guard.failures) || guard.failures.some(t => typeof t !== "number" || !Number.isSafeInteger(t) || t < 0)) throw Error("Pairing guard failures is not an array of non-negative integers");
  if (guard.lockedUntil !== null && (typeof guard.lockedUntil !== "string" || Number.isNaN(Date.parse(guard.lockedUntil)))) throw Error("Pairing guard lockedUntil is not a valid timestamp or null");
}
function rowToGuard(data: string): PairingGuard | null {
  let value: unknown;
  try { value = JSON.parse(data); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const guard = value as Partial<PairingGuard>;
  assertPairingGuard(guard);
  return { failures: guard.failures as number[], lockedUntil: guard.lockedUntil as string | null };
}
function readStore(db: Database.Database): PairingStore {
  const codes: PairingCodeRecord[] = [];
  const rows = db.prepare("SELECT data FROM pairing_codes ORDER BY rowid").all() as Array<{ data: string }>;
  for (const row of rows) { const rec = rowToCode(row.data); if (rec) codes.push(rec); }
  const guards: Record<string, PairingGuard> = {};
  const guardRows = db.prepare("SELECT channelId, data FROM pairing_guards").all() as Array<{ channelId: string; data: string }>;
  for (const row of guardRows) { const guard = rowToGuard(row.data); if (guard) guards[row.channelId] = guard; }
  return { codes, guards };
}
// Failure visibility (gap found 2026-11-14, hourly run
// 14:04 EST): the pairing store holds the codes and the
// lockout guards that decide who may join a channel's owner
// list, and every touch opened it raw. readPairingStore is
// the read door other stores cite as their precedent, and
// pairingStatus rides it into the dashboard /api/status
// payload; the Telegram bridge redeems through
// redeemPairingCode on every stranger's code-shaped message,
// and the CLI issues through issuePairingCode. A dead
// pairing.db threw raw into whichever catch happened to wrap
// the call (the status payload dying raw, a redemption
// dying mid-flow with the pairing seam unnamed), and no
// pairing-failed kind existed, so the class was
// uncountable - here the losses are security-shaped, because
// the guards in this store ARE the 5-failure lockout record.
// Now the store's touches own their failure (the channels /
// links precedent): a failed touch ledgers ONE pairing-failed
// line (phase read for readPairingStore, redeem for
// redeemPairingCode's store work, issue for
// issuePairingCode's; actor sam; the verbatim reason
// collapsed and capped; never any pairing record - code
// hashes and guard counts are security data, not failure
// data), tags the error, and rethrows exactly, so every
// caller's handling is unchanged and pairing still fails
// closed (never folded as no codes / no guards, which would
// silently erase a live code and reset a lockout). An absent
// store still reads the empty snapshot with no line and
// creates nothing, and torn row payloads still parse
// forgiving - only the store touch is guarded.
export type PairingPhase = "read" | "redeem" | "issue";

export function pairingFailureSummary(phase: PairingPhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Pairing " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a pairing-failed line carries (census sprint
 * 2026-11-17): recordPairingFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function pairingFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordPairingFailure(root: string, phase: PairingPhase, error: unknown): void {
  const reason = pairingFailureReason(error);
  recordActivity(root, "sam", "pairing-failed", pairingFailureSummary(phase, reason));
}

function tagPairingLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { pairingLedgered?: boolean }).pairingLedgered = true;
  }
}

export function isPairingLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { pairingLedgered?: boolean }).pairingLedgered === true;
}

function failPairing(root: string, phase: PairingPhase, error: unknown): never {
  if (!isPairingLedgered(error)) recordPairingFailure(root, phase, error);
  tagPairingLedgered(error);
  throw error;
}

// The pairing failed history scorecard (2026-11-23, the
// measured-proof series): the pairing store's touches ledger
// every failure as a "pairing-failed" line through the ONE
// writer above (pairingFailureSummary, fixed shape "Pairing
// <phase> failed: <reason>", phases read / redeem / issue,
// ridden by recordPairingFailure from the store's read door,
// the redeem path, and the issue path, actor sam) - but the
// class was never folded, so how often the store that holds
// the pairing codes and the 5-failure lockout guards failed
// a touch was invisible in aggregate. The pairing history
// scorecard folds only the lifecycle lines (issued /
// redeemed / lockout), never these failure lines. Every
// failure line is by construction a pairing touch that did
// not complete its store work, and here the losses are
// security-shaped (the guards in this store ARE the lockout
// record), so the verdict is attention when any failure was
// ever recorded or any line is unparseable, else clear. The
// parser learns only the writer's fixed shape: one of the
// three phases and a non-empty reason, consumed and never
// printed. A line from any other kind never parses. The
// fold is counts only: no stamp, no reason, no verbatim
// summary, and no pairing record ever surfaces (code hashes
// and guard counts are security data and never enter the
// writer's line either). A pure read: it creates nothing,
// issues nothing, and redeems nothing - the pairing seams
// themselves are untouched.
export function parsePairingFailedSummary(summary: string): { phase: PairingPhase } | null {
  const m = /^Pairing (read|redeem|issue) failed: ([\s\S]+)$/.exec(summary);
  if (!m) return null;
  if (!(m[2] ?? "").trim()) return null;
  return { phase: m[1] as PairingPhase };
}

export function pairingFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "pairing-failed" });
  let failed = 0;
  let unparseable = 0;
  let read = 0;
  let redeem = 0;
  let issue = 0;
  for (const line of lines) {
    const parsed = parsePairingFailedSummary(line.summary);
    if (parsed) {
      failed += 1;
      if (parsed.phase === "read") read += 1;
      else if (parsed.phase === "redeem") redeem += 1;
      else issue += 1;
      continue;
    }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Pairing failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(read) + " read");
  parts.push(String(redeem) + " redeem");
  parts.push(String(issue) + " issue");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

// The store's read door (the heartbeatState / episodeEvidence
// precedent): the full pairing snapshot read through the store's own
// shape. A pure read on an install with neither file creates nothing.
export function readPairingStore(root: string): PairingStore {
  if (!storeExists(root)) return { codes: [], guards: {} };
  let db: Database.Database;
  try { db = openPairingStore(root); } catch (error) { failPairing(root, "read", error); }
  try { return readStore(db!); } catch (error) { failPairing(root, "read", error); }
  finally { db!.close(); }
}
function hashCode(normalized: string): string { return createHash("sha256").update("sam-pairing:" + normalized).digest("hex"); }
function hashEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// Normalize a typed code: case-insensitive, dashes/spaces ignored. Returns
// null when the text is not code-shaped at all (an ordinary message).
export function normalizePairingCode(input: string): string | null {
  const flat = input.toUpperCase().replace(/[\s-]+/g, "");
  if (flat.length !== PAIRING_CODE_LENGTH) return null;
  for (const ch of flat) if (!PAIRING_ALPHABET.includes(ch)) return null;
  return flat;
}
// Extract a pairing attempt from an incoming message: the whole message is
// the code, or an explicit "pair <code>" / "/pair <code>" command. Anything
// else is conversation, not an attempt, and must not burn the failure budget.
export function pairingAttemptCode(text: string): string | null {
  const trimmed = text.trim();
  const whole = normalizePairingCode(trimmed);
  if (whole) return whole;
  const m = /^\/?pair[:\s]+(\S+)$/i.exec(trimmed);
  return m ? normalizePairingCode(m[1]) : null;
}
export function formatPairingCode(normalized: string): string { return normalized.slice(0, 4) + "-" + normalized.slice(4); }

export function findChannel(root: string, idOrName: string): Channel {
  const found = channels(root).find(c => c.id === idOrName) ?? channels(root).find(c => c.name === idOrName);
  if (!found) throw Error(channelNameBlocker(root, idOrName) ?? ("Channel not found: " + idOrName));
  return found;
}

// Issue a fresh code for a telegram channel. One live code per channel:
// issuing retires the previous unused code, so a re-issue is also the
// revoke. The plaintext is returned exactly once; only its hash is stored.
export function issuePairingCode(root: string, idOrName: string, now = Date.now()): { channel: string; profile: string; code: string; expiresAt: string } {
  const channel = findChannel(root, idOrName);
  if (channel.kind !== "telegram") throw Error("Pairing codes are for telegram channels (owner ids are telegram user ids)");
  if (!channel.enabled) throw Error("Channel is disabled: " + channel.name);
  let normalized = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) normalized += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)];
  const rec: PairingCodeRecord = {
    id: randomUUID(), channelId: channel.id, codeHash: hashCode(normalized),
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + PAIRING_TTL_MS).toISOString(),
  };
  let db: Database.Database;
  try { db = openPairingStore(root); } catch (error) { failPairing(root, "issue", error); }
  try {
    const issue = db!.transaction(() => {
      // Retire this channel's previous live codes, one row update each.
      const all = db.prepare("SELECT id, data FROM pairing_codes ORDER BY rowid").all() as Array<{ id: string; data: string }>;
      for (const row of all) {
        const existing = rowToCode(row.data);
        if (existing && existing.channelId === channel.id && !existing.usedAt && !existing.retired) {
          existing.retired = true;
          db.prepare("UPDATE pairing_codes SET data = ? WHERE id = ?").run(JSON.stringify(existing), existing.id);
        }
      }
      db.prepare("INSERT INTO pairing_codes (id, data) VALUES (?, ?)").run(rec.id, JSON.stringify(rec));
      // The 64-record cap, pruned oldest-first (the old slice(-64)).
      const { n } = db.prepare("SELECT COUNT(*) AS n FROM pairing_codes").get() as { n: number };
      if (n > MAX_CODE_RECORDS) {
        db.prepare("DELETE FROM pairing_codes WHERE rowid IN (SELECT rowid FROM pairing_codes ORDER BY rowid ASC LIMIT ?)").run(n - MAX_CODE_RECORDS);
      }
    });
    issue();
  } catch (error) { failPairing(root, "issue", error); }
  finally { db!.close(); }
  recordActivity(root, channel.profile, "pairing-issued", pairingIssuedLedgerSummary(channel.name, rec.expiresAt));
  return { channel: channel.name, profile: channel.profile, code: formatPairingCode(normalized), expiresAt: rec.expiresAt };
}

export type RedeemResult =
  | { ok: true; channel: Channel }
  | { ok: false; reason: "locked" | "invalid" | "expired" | "used" | "retired" };

// Redeem a code for a sender id. Every non-locked failure (wrong, expired,
// used, retired) counts toward the channel's lockout; the lock check runs
// first and refuses even the correct code while it stands. On success the
// sender joins ownerIds, the code is consumed, and the failure count clears.
export function redeemPairingCode(root: string, channelId: string, rawCode: string, userId: number, now = Date.now()): RedeemResult {
  const channel = channels(root).find(c => c.id === channelId);
  if (!channel) throw Error("Channel not found: " + channelId);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw Error("Invalid owner id");
  let db: Database.Database;
  try { db = openPairingStore(root); } catch (error) { failPairing(root, "redeem", error); }
  try {
    const guardRow = db!.prepare("SELECT data FROM pairing_guards WHERE channelId = ?").get(channelId) as { data: string } | undefined;
    const guard: PairingGuard = (guardRow ? rowToGuard(guardRow.data) : null) ?? { failures: [], lockedUntil: null };
    if (guard.lockedUntil && now < Date.parse(guard.lockedUntil)) return { ok: false, reason: "locked" };
    if (guard.lockedUntil) { guard.lockedUntil = null; guard.failures = []; }
    const saveGuard = (next: PairingGuard) => {
      db.prepare("INSERT INTO pairing_guards (channelId, data) VALUES (?, ?) ON CONFLICT(channelId) DO UPDATE SET data = excluded.data")
        .run(channelId, JSON.stringify(next));
    };
    const fail = (reason: "invalid" | "expired" | "used" | "retired"): RedeemResult => {
      guard.failures = [...guard.failures.filter(t => now - t < FAILURE_WINDOW_MS), now];
      if (guard.failures.length >= MAX_FAILURES) {
        guard.lockedUntil = new Date(now + LOCK_MS).toISOString();
        guard.failures = [];
        saveGuard(guard);
        recordActivity(root, channel.profile, "pairing-lockout", pairingLockoutLedgerSummary(channel.name, guard.lockedUntil));
        return { ok: false, reason: "locked" };
      }
      saveGuard(guard);
      return { ok: false, reason };
    };
    const normalized = normalizePairingCode(rawCode);
    if (!normalized) return fail("invalid");
    const digest = hashCode(normalized);
    const rows = db.prepare("SELECT id, data FROM pairing_codes ORDER BY rowid").all() as Array<{ id: string; data: string }>;
    let rec: PairingCodeRecord | null = null;
    for (const row of rows) {
      const candidate = rowToCode(row.data);
      if (candidate && candidate.channelId === channelId && hashEquals(candidate.codeHash, digest)) { rec = candidate; break; }
    }
    if (!rec) return fail("invalid");
    if (rec.retired) return fail("retired");
    if (rec.usedAt) return fail("used");
    if (now >= Date.parse(rec.expiresAt)) return fail("expired");
    rec.usedBy = userId;
    rec.usedAt = new Date(now).toISOString();
    guard.failures = [];
    guard.lockedUntil = null;
    // Consume + clear in one transaction: neither half can revert alone.
    const consume = db.transaction(() => {
      db.prepare("UPDATE pairing_codes SET data = ? WHERE id = ?").run(JSON.stringify(rec), (rec as PairingCodeRecord).id);
      saveGuard(guard);
    });
    consume();
  } catch (error) { failPairing(root, "redeem", error); }
  finally { db!.close(); }
  const updated = setChannelOwners(root, channelId, [...channel.ownerIds, userId]);
  recordActivity(root, channel.profile, "pairing-redeemed", pairingRedeemedLedgerSummary(userId, channel.name));
  return { ok: true, channel: updated };
}

// The ONE writers for the pairing lifecycle's activity lines,
// so the history scorecard's parsers below can never drift
// from the seams they count. The shapes are byte-identical to
// what issuePairingCode, redeemPairingCode, and its lockout
// branch wrote inline before these writers existed.
export function pairingIssuedLedgerSummary(channelName: string, expiresAt: string): string {
  return "Pairing code issued for channel " + channelName + " (expires " + expiresAt + ")";
}
export function pairingRedeemedLedgerSummary(userId: number, channelName: string): string {
  return "Paired telegram user " + String(userId) + " as an owner of channel " + channelName;
}
export function pairingLockoutLedgerSummary(channelName: string, lockedUntil: string): string {
  return "Pairing locked for channel " + channelName + " until " + lockedUntil + " after repeated failed attempts";
}

// The pairing history scorecard (2026-11-21, the
// measured-proof series): every pairing lifecycle event has
// ledgered as a pairing-issued / pairing-redeemed /
// pairing-lockout line since pairing landed - until now as
// inline concatenation at the seams, with no ONE writer and
// no fold, so how many codes were ever issued, how many
// redemptions ever landed an owner, and whether the
// anti-brute-force lockout has EVER tripped was invisible in
// aggregate (pairingStatus reads only the current store - a
// lockout that tripped and expired leaves no surface
// remembering it happened). A lockout is the security signal
// of the three - someone burned the failure budget against
// a channel - so the verdict is attention only when any
// lockout was ever recorded or a line is unparseable, else
// clear. This text folds the three classes to counts only,
// on ONE line: issued, redeemed, and lockout counts, the
// distinct-channel count as a number only, and the total.
// No stamp, no actor, no channel name, no user id, and no
// verbatim summary enters the text - the summaries carry
// channel names, expiry and lockout stamps, and the paired
// user's id, which the fold consumes and never prints. A
// pure read: it creates nothing, issues nothing, and redeems
// nothing - the pairing seams themselves are untouched
// beyond riding their ONE writers.
export function parsePairingIssuedSummary(summary: string): { channel: string } | null {
  const m = /^Pairing code issued for channel (.+) \(expires (\S+)\)$/.exec(summary);
  if (!m || !m[1].trim()) return null;
  if (!m[2].includes("T") || Number.isNaN(Date.parse(m[2]))) return null;
  return { channel: m[1] };
}
export function parsePairingRedeemedSummary(summary: string): { channel: string } | null {
  const m = /^Paired telegram user (\d+) as an owner of channel (.+)$/.exec(summary);
  if (!m || !m[2].trim()) return null;
  const userId = Number(m[1]);
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;
  return { channel: m[2] };
}
export function parsePairingLockoutSummary(summary: string): { channel: string } | null {
  const m = /^Pairing locked for channel (.+) until (\S+) after repeated failed attempts$/.exec(summary);
  if (!m || !m[1].trim()) return null;
  if (!m[2].includes("T") || Number.isNaN(Date.parse(m[2]))) return null;
  return { channel: m[1] };
}

export function pairingHistoryScorecardText(root: string): string {
  const issuedLines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "pairing-issued" });
  const redeemedLines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "pairing-redeemed" });
  const lockoutLines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "pairing-lockout" });
  let issued = 0;
  let redeemed = 0;
  let lockouts = 0;
  let unparseable = 0;
  const channelNames = new Set<string>();
  for (const line of issuedLines) {
    const parsed = parsePairingIssuedSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    issued += 1;
    channelNames.add(parsed.channel);
  }
  for (const line of redeemedLines) {
    const parsed = parsePairingRedeemedSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    redeemed += 1;
    channelNames.add(parsed.channel);
  }
  for (const line of lockoutLines) {
    const parsed = parsePairingLockoutSummary(line.summary);
    if (!parsed) { unparseable += 1; continue; }
    lockouts += 1;
    channelNames.add(parsed.channel);
  }
  const total = issuedLines.length + redeemedLines.length + lockoutLines.length;
  const parts: string[] = [];
  parts.push("Pairing history: " + (lockouts > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(issued) + " issued");
  parts.push(String(redeemed) + " redeemed");
  parts.push(String(lockouts) + " lockouts");
  parts.push(String(channelNames.size) + " distinct channels");
  parts.push(String(total) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

export interface PairingChannelStatus { channel: string; channelId: string; profile: string; owners: number; liveCode: boolean; codeExpiresAt: string | null; recentFailures: number; lockedUntil: string | null }
export function pairingStatus(root: string, now = Date.now()): PairingChannelStatus[] {
  const store: PairingStore = storeExists(root) ? readPairingStore(root) : { codes: [], guards: {} };
  return channels(root).filter(c => c.kind === "telegram").map(c => {
    const live = store.codes.find(r => r.channelId === c.id && !r.usedAt && !r.retired && now < Date.parse(r.expiresAt));
    const guard = store.guards[c.id];
    const lockedUntil = guard?.lockedUntil && now < Date.parse(guard.lockedUntil) ? guard.lockedUntil : null;
    return {
      channel: c.name, channelId: c.id, profile: c.profile, owners: c.ownerIds.length,
      liveCode: !!live, codeExpiresAt: live ? live.expiresAt : null,
      recentFailures: guard ? guard.failures.filter(t => now - t < FAILURE_WINDOW_MS).length : 0,
      lockedUntil,
    };
  });
}
