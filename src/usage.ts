import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TURN_ROUTES, type TurnRoute } from "./budgets.js";
import type { ModelTier } from "./model-routing.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";
import { ChatStore } from "./chats.js";

// Token spend accounting (program P11): every model response that carries
// a provider usage object lands one line in .sam/usage.jsonl, stamped with
// the actor, route, tier, and model that actually ran. The dashboard status
// and `sam usage` aggregate the same ledger, so spend is visible per model,
// per route/tier, and per profile - a heartbeat poll on the cheap tier
// reads differently from a deep background run because it IS recorded
// differently. Recording is best-effort: accounting never breaks a turn,
// and a failed write ledgers one usage-failed activity line instead of
// vanishing (the summaries keep reading the frozen totals as truth, so
// the failure line is the only signal they have stopped moving).
// Reading is the opposite discipline: a failed read ledgers the same
// one line and rethrows, because a summary folded from an unreadable
// ledger would report zero spend as truth (see readUsage).
// A provider that reports no usage records nothing (never an invented 0).
export interface UsageEntry {
  at: string;
  actor: string;
  route: TurnRoute;
  tier: ModelTier;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

function usagePath(root: string): string {
  return join(resolve(root), ".sam", "usage.jsonl");
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// One ledger line per failed usage write (gap found 2026-11-13):
// accounting never breaks a turn, but a dead usage ledger must not
// read as frozen-but-true spend forever either - the summaries
// below keep reporting the totals they can read, so the failure
// line in the activity ledger is the only signal that the numbers
// have stopped moving. The reason is the error's own words
// (collapsed, capped); the entry's token counts never enter it.
export function usageFailureSummary(model: string, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Usage record failed for model " + model + ": " + clean).slice(0, 200);
}

/**
 * The reason a usage-failed line carries (census sprint
 * 2026-11-17): recordUsageFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function usageFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordUsageFailure(root: string, actor: string, model: string, error: unknown): void {
  const reason = usageFailureReason(error);
  recordActivity(root, actor, "usage-failed", usageFailureSummary(model, reason));
}

// One ledger line per failed usage READ (gap found 2026-11-13,
// hourly run 19:04): the read seam was the one silent touch left
// in the accounting pair - readUsage folded a dead read to []
// with no line anywhere, so every summary reported 0 calls /
// 0 tokens for all time, indistinguishable from a fresh install
// that has spent nothing. The reader is the system, so the line
// carries actor "sam" (the session-caps read precedent) and no
// model; token counts never enter it.
export function usageReadFailureSummary(reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Usage ledger read failed: " + clean).slice(0, 200);
}

/**
 * The reason a usage-failed line carries (census sprint
 * 2026-11-17): recordUsageReadFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function usageReadFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordUsageReadFailure(root: string, error: unknown): void {
  const reason = usageReadFailureReason(error);
  recordActivity(root, "sam", "usage-failed", usageReadFailureSummary(reason));
}

export type UsageWhat = "record" | "ledger read";

// The usage failed history scorecard (2026-11-23, the
// measured-proof series): the usage ledger ledgers every failed
// touch as a "usage-failed" line through the TWO writers above
// (usageFailureSummary for a failed record, naming the model;
// usageReadFailureSummary for a failed ledger read, no model),
// ridden by recordUsageFailure / recordUsageReadFailure - but
// the class was never folded, so how often the spend ledger's
// own touches died was invisible in aggregate; the usage
// summary folds the successful entries, never these failure
// lines. The parser learns only the writers' fixed shapes: a
// record line (a model and a non-empty reason) or a ledger
// read line (a non-empty reason), the reason consumed and
// never printed. A line from any other kind never parses. The
// fold is counts only: no stamp, no actor, no operation name,
// no model name, no reason, no verbatim summary - distinct
// operations and distinct models surface as numbers only.
export function parseUsageFailedSummary(summary: string): { what: UsageWhat; model: string | null } | null {
  const read = /^Usage ledger read failed: ([\s\S]+)$/.exec(summary);
  if (read) {
    if (!(read[1] ?? "").trim()) return null;
    return { what: "ledger read", model: null };
  }
  const rec = /^Usage record failed for model (.+?): ([\s\S]+)$/.exec(summary);
  if (!rec) return null;
  const model = (rec[1] ?? "").trim();
  const reason = rec[2] ?? "";
  if (!model || !reason.trim()) return null;
  return { what: "record", model };
}

export function usageFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "usage-failed" });
  let failed = 0;
  let unparseable = 0;
  const whats = new Set<string>();
  const models = new Set<string>();
  for (const line of lines) {
    const parsed = parseUsageFailedSummary(line.summary);
    if (parsed) {
      failed += 1;
      whats.add(parsed.what);
      if (parsed.model !== null) models.add(parsed.model);
      continue;
    }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Usage failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(whats.size) + " distinct operations");
  parts.push(String(models.size) + " distinct models");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

export function recordUsage(
  root: string,
  entry: Omit<UsageEntry, "at" | "totalTokens"> & { totalTokens?: number },
): UsageEntry | null {
  // Validation stays silent by design: a provider that reports no
  // (or malformed) usage records nothing - that is not a failure.
  if (!validCount(entry.promptTokens) || !validCount(entry.completionTokens)) return null;
  const total = validCount(entry.totalTokens)
    ? entry.totalTokens
    : entry.promptTokens + entry.completionTokens;
  const line: UsageEntry = {
    at: new Date().toISOString(),
    actor: String(entry.actor || "sam").slice(0, 64),
    route: entry.route,
    tier: entry.tier,
    model: String(entry.model || "unknown").slice(0, 128),
    promptTokens: entry.promptTokens,
    completionTokens: entry.completionTokens,
    totalTokens: total,
  };
  try {
    mkdirSync(join(resolve(root), ".sam"), { recursive: true });
    appendFileSync(usagePath(root), JSON.stringify(line) + "\n");
    return line;
  } catch (error) {
    recordUsageFailure(root, line.actor, line.model, error);
    return null;
  }
}

// Prompt/completion token grading (gap found 2026-12-05,
// hourly run 09:04 EST): the fold below cast each stored
// line straight to UsageEntry and filtered only on
// validCount(totalTokens) - promptTokens and
// completionTokens were never graded, while summarize's
// add() sums all three raw into every bucket (totals,
// byModel, byRoute, byTier, byActor). A stored count
// carried as anything else therefore corrupted every
// bucket through arithmetic while the one graded field
// stayed true: a string concatenated ("900" + "abc"
// beside real rows read promptTokens as the string
// "900abc-500000900"), a negative silently erased real
// spend from its bucket, and a numeric string folded
// digit-wise ("3005000"). recordUsage writes only
// validCount values by construction, so a stored entry
// exists only with whole non-negative counts - a string,
// a fraction, a negative, NaN, null, a boolean, or an
// object is misshapen here. The fold now grades every
// ADMITTED entry (the totalTokens filter keeps its
// standing contract: a row whose total is misshapen is
// not admitted, unchanged) through this seam: the first
// misshapen count dies on a named plain Error (the shape
// only, never the value). A non-negative safe integer
// passes, however large: the grade is shape only, never
// a value ruling. A grade failure rides the read seam's
// standing fail-closed handling exactly (one usage-failed
// "ledger read" line through recordUsageReadFailure and
// a rethrow): per-record isolation is impossible here by
// arithmetic - a summand cannot be skipped without
// understating the spend record - so the summaries
// surface the error instead of a false bucket. Torn
// lines keep their ignore contract (a line that does not
// parse was never a record).
export function assertUsageTokenCounts(entry: UsageEntry): void {
  if (!validCount(entry.promptTokens)) throw Error("Usage promptTokens is not a non-negative integer");
  if (!validCount(entry.completionTokens)) throw Error("Usage completionTokens is not a non-negative integer");
}

export function readUsage(root: string): UsageEntry[] {
  // The read seam follows the house contract fail-closed (gap
  // found 2026-11-13, hourly run 19:04): this ledger is a spend
  // RECORD whose summaries are quoted as truth, and a dead read
  // folded to [] reads as zero spend for all time - the unsafe
  // lie, understating spend to nothing while the class stayed
  // uncountable. So a failed filesystem touch ledgers ONE
  // usage-failed line (the read recorder above) and rethrows
  // exactly: usageSummary / usageToday / the CLI list surface
  // the error instead of a false zero, now with the true cause
  // countable under its own kind (the session-caps /
  // verification / goldfish read precedent). An absent ledger
  // still reads [] - a fresh install has genuinely spent
  // nothing - and per-line torn parsing stays forgiving; only
  // the filesystem touch is guarded.
  const file = usagePath(root);
  let raw: string | null;
  try {
    raw = existsSync(file) ? readFileSync(file, "utf8") : null;
  } catch (error) {
    recordUsageReadFailure(root, error);
    throw error;
  }
  if (raw === null) return [];
  const entries: UsageEntry[] = [];
  try {
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let parsed: UsageEntry | null;
      try { parsed = JSON.parse(line) as UsageEntry; } catch { parsed = null; }
      if (parsed === null || !validCount(parsed.totalTokens)) continue;
      assertUsageTokenCounts(parsed);
      entries.push(parsed);
    }
  } catch (error) {
    recordUsageReadFailure(root, error);
    throw error;
  }
  return entries;
}

export interface UsageBucket {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface UsageSummary extends UsageBucket {
  byModel: Record<string, UsageBucket>;
  byRoute: Record<string, UsageBucket>;
  byTier: Record<string, UsageBucket>;
  byActor: Record<string, UsageBucket>;
  lastAt: string | null;
}

function emptyBucket(): UsageBucket {
  return { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function add(bucket: UsageBucket, entry: UsageEntry): void {
  bucket.calls++;
  bucket.promptTokens += entry.promptTokens || 0;
  bucket.completionTokens += entry.completionTokens || 0;
  bucket.totalTokens += entry.totalTokens || 0;
}

function summarize(entries: UsageEntry[]): UsageSummary {
  const summary: UsageSummary = {
    ...emptyBucket(),
    byModel: {},
    byRoute: {},
    byTier: {},
    byActor: {},
    lastAt: null,
  };
  for (const entry of entries) {
    add(summary, entry);
    for (const [map, key] of [
      [summary.byModel, entry.model],
      [summary.byRoute, entry.route],
      [summary.byTier, entry.tier],
      [summary.byActor, entry.actor],
    ] as Array<[Record<string, UsageBucket>, string]>) {
      if (!map[key]) map[key] = emptyBucket();
      add(map[key], entry);
    }
    if (!summary.lastAt || entry.at > summary.lastAt) summary.lastAt = entry.at;
  }
  return summary;
}

export function usageSummary(
  root: string,
  filter: { actor?: string; route?: string; model?: string } = {},
): UsageSummary {
  return summarize(readUsage(root).filter(entry => {
    if (filter.actor && entry.actor !== filter.actor) return false;
    if (filter.route && entry.route !== filter.route) return false;
    if (filter.model && entry.model !== filter.model) return false;
    return true;
  }));
}

function normalizeUsageProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The ONE source for why a usage summary cannot be filtered
 *  to this actor: the name is not in the profile registry
 *  ("sam", the implicit core profile, plus every registered
 *  agent), so no turn ever recorded spend under it - yet the
 *  raw filter's honest answer for a name with no rows is a
 *  ZERO summary (0 calls, 0 tokens, lastAt null), byte-
 *  identical in shape to a registered profile that genuinely
 *  spent nothing: a folded typo ("DIP" for "dip", "Second
 *  Shift" for "second-shift") silently reports that the
 *  profile spent nothing, ever, at the door the owner uses
 *  to read what a profile has spent - the filter phantom's
 *  most dangerous direction, here over the spend record
 *  itself (live proof 2026-11-30: --actor DIP, nosuchprofile,
 *  and "Second Shift" all printed the zero summary exit 0
 *  while exact dip holds 121 calls / 1,279,781 tokens).
 *  When exactly one valid profile matches the bad name
 *  folded for case and separators, the refusal names it.
 *  Null means the actor can be named. usageSummary itself
 *  stays permissive by design: the dashboard status and the
 *  observability fold name their actor by construction (or
 *  not at all), and a profile removed after spend was
 *  recorded under it leaves that spend readable at the store
 *  seam - it is NOT gated here. */
export function usageSummaryBlocker(root: string, actor: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(actor)) return null;
  const target = normalizeUsageProfileName(actor ?? "");
  const matches = target ? names.filter(n => normalizeUsageProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + actor + "\" in usage summary filter. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

function normalizeUsageRouteName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** The ONE source for why a usage summary cannot be filtered
 *  to this route: the value is not one of SAM's own turn
 *  routes (TURN_ROUTES in budgets.ts - "chat", "heartbeat",
 *  "background", the closed TurnRoute vocabulary every usage
 *  row is stamped from), so no row was ever recorded under
 *  it - yet the raw filter's honest answer for a route with
 *  no rows is the ZERO summary (0 calls, 0 tokens, lastAt
 *  null), byte-identical in shape to a real route that
 *  genuinely spent nothing: a folded typo ("Heart-Beat" for
 *  "heartbeat") silently reports that the route spent
 *  nothing, ever, at the door the owner uses to read what a
 *  route has spent (live proof 2026-12-02: exact "heartbeat"
 *  read 138 calls / 1,442,752 tokens on the live install
 *  while "Heart-Beat" printed the zero summary exit 0).
 *  The route gate sat unbuilt beside the actor gate under
 *  the note that --route / --model "name provider facts,
 *  not registry entries" - true for --model (a provider's
 *  model id, free-form, still raw below), but the route is
 *  SAM's own fixed vocabulary, the class this census gates
 *  (run kinds, memory kinds, risk classes, operative
 *  states). When exactly one valid route matches the bad
 *  value folded for case and separators, the refusal names
 *  it. Null means the route can be named. */
export function usageRouteBlocker(route: string): string | null {
  if ((TURN_ROUTES as readonly string[]).includes(route)) return null;
  const target = normalizeUsageRouteName(route ?? "");
  const matches = target ? TURN_ROUTES.filter(r => normalizeUsageRouteName(r) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown route \"" + route + "\" in usage summary filter. Valid routes: " + TURN_ROUTES.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

/** The CLI summary door's name for a resolved route: an
 *  exact route reads back as itself; anything else throws
 *  the usageRouteBlocker refusal, so the door rides only a
 *  canonical TurnRoute into the summary. */
export function findRouteForUsageSummary(route: string): TurnRoute {
  const blocker = usageRouteBlocker(route);
  if (blocker) throw new Error(blocker);
  return route as TurnRoute;
}

/** The CLI summary door's gated read: a GIVEN --actor
 *  resolves through usageSummaryBlocker FIRST and a GIVEN
 *  --route through usageRouteBlocker, and only resolved
 *  values are read, so its zero summary then truly means
 *  that profile / route spent nothing; no --actor and no
 *  --route still summarize everything, unchanged, and the
 *  --model filter rides raw as before (it names a provider
 *  fact, not a SAM registry entry). A refused summary reads
 *  nothing and records nothing. */
export function findUsageSummary(
  root: string,
  filter: { actor?: string; route?: string; model?: string } = {},
): UsageSummary {
  if (filter.actor !== undefined) {
    const blocker = usageSummaryBlocker(root, filter.actor);
    if (blocker) throw new Error(blocker);
  }
  const route = filter.route !== undefined ? findRouteForUsageSummary(filter.route) : undefined;
  return usageSummary(root, { ...filter, route });
}

/** Today's ledger only. The all-time summary is a different number and
 *  must not be labeled as today. The day is the UTC date of `now`. */
export function usageToday(root: string, now: Date = new Date()): UsageSummary {
  const day = now.toISOString().slice(0, 10);
  return summarize(readUsage(root).filter(entry => typeof entry.at === "string" && entry.at.slice(0, 10) === day));
}
