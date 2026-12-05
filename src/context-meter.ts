import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TurnRoute } from "./budgets.js";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";
import { ChatStore } from "./chats.js";

// Context metering (Program H, self-knowledge item D - filed
// requirement 5): injected-context size per turn is a
// first-class measured metric, next to cost per completed task.
//
// The lesson is Mita's own 2026-11-13 bloat diagnosis: standing
// context had regrown to ~72K tokens carried on EVERY turn
// before anyone measured it; the felt slowness was real for
// weeks before the number existed. Sam already counted
// provider tokens after the fact (usage.jsonl) and audited the
// FIXED system load on demand (context-audit), but the actual
// context a turn injected - system tiers, standing law, recall,
// the compaction summary, the kept history - was never measured
// per turn, so growth in the volatile tiers was invisible until
// it hurt. Now every assembled chat turn records one line in
// .sam/context.jsonl with the breakdown, and `sam usage
// context` reads it beside the token spend.
//
// The accounting discipline is the usage ledger's own:
// recording is best-effort (a failed write ledgers ONE
// context-failed line and never breaks a turn), reading fails
// closed (a failed read ledgers the same one line and
// rethrows, because a summary folded from an unreadable ledger
// would report zero context as truth). Sizes are characters and
// word counts measured locally at assembly - the honest local
// measure, independent of any provider's tokenizer.
export interface ContextMeterEntry {
  at: string;
  actor: string;
  route: TurnRoute;
  systemChars: number;
  lawChars: number;
  recallChars: number;
  standingChars: number;
  summaryChars: number;
  historyChars: number;
  totalChars: number;
  totalWords: number;
}

function contextPath(root: string): string {
  return join(resolve(root), ".sam", "context.jsonl");
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function contextMeterFailureSummary(phase: "write" | "read", reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Context meter " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a context-failed line carries (census sprint
 * 2026-11-17): recordContextMeterFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function contextMeterFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordContextMeterFailure(root: string, actor: string, phase: "write" | "read", error: unknown): void {
  const reason = contextMeterFailureReason(error);
  recordActivity(root, actor, "context-failed", contextMeterFailureSummary(phase, reason));
}

// The context failed history scorecard (2026-11-22, the
// measured-proof series): the meter ledgers every failed
// context.jsonl write or read as a "context-failed" line
// through the ONE writer above, and self-work ranks the class
// as a defect keyed by phase - but the class was never folded,
// so how often the meter's own ledger died was invisible in
// aggregate. The parser learns only the two fixed phases the
// seam writes; a reason is consumed and never printed, and a
// line from any other kind never parses. The fold is counts
// only: no stamp, no actor, no phase name, no verbatim reason.
export function parseContextFailedSummary(summary: string): { phase: string } | null {
  const m = /^Context meter (write|read) failed: ([\s\S]+)$/.exec(summary);
  if (!m) return null;
  const reason = m[2] ?? "";
  if (!reason.trim()) return null;
  return { phase: m[1] ?? "" };
}

export function contextFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "context-failed" });
  let failed = 0;
  let unparseable = 0;
  const phases = new Set<string>();
  for (const line of lines) {
    const parsed = parseContextFailedSummary(line.summary);
    if (parsed) {
      failed += 1;
      phases.add(parsed.phase);
      continue;
    }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Context failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(phases.size) + " distinct phases");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

export function recordContextMeter(
  root: string,
  entry: Omit<ContextMeterEntry, "at">,
): ContextMeterEntry | null {
  const fields = [entry.systemChars, entry.lawChars, entry.recallChars, entry.standingChars, entry.summaryChars, entry.historyChars, entry.totalChars, entry.totalWords];
  if (!fields.every(validCount)) return null;
  const line: ContextMeterEntry = {
    at: new Date().toISOString(),
    actor: String(entry.actor || "sam").slice(0, 64),
    route: entry.route,
    systemChars: entry.systemChars,
    lawChars: entry.lawChars,
    recallChars: entry.recallChars,
    standingChars: entry.standingChars,
    summaryChars: entry.summaryChars,
    historyChars: entry.historyChars,
    totalChars: entry.totalChars,
    totalWords: entry.totalWords,
  };
  try {
    mkdirSync(join(resolve(root), ".sam"), { recursive: true });
    appendFileSync(contextPath(root), JSON.stringify(line) + "\n");
    return line;
  } catch (error) {
    recordContextMeterFailure(root, line.actor, "write", error);
    return null;
  }
}

// Context tier count grading (gap found 2026-12-05,
// hourly run 10:04 EST): the fold below cast each stored
// line straight to ContextMeterEntry and filtered only on
// validCount(totalChars) && validCount(totalWords) - the
// six tier fields (systemChars, lawChars, recallChars,
// standingChars, summaryChars, historyChars) were never
// graded, while summarize sums all six raw into the
// summary the CLI `usage context` surface quotes as the
// measured size of what a profile's turns injected. A
// stored count carried as anything else therefore
// corrupted its bucket through arithmetic while the two
// graded fields stayed true: a string concatenated
// ("900" + "abc" beside real rows read systemChars as
// the string "900abc900900"), a negative silently erased
// real context from its bucket (lawChars -499700), and a
// numeric string folded digit-wise (historyChars
// "3005000"). recordContextMeter writes only validCount
// values by construction, so a stored entry exists only
// with whole non-negative counts - a string, a fraction,
// a negative, NaN, null, a boolean, or an object is
// misshapen here. The fold now grades every ADMITTED
// entry (the totalChars / totalWords filter keeps its
// standing contract: a row whose totals are misshapen is
// not admitted, unchanged) through this seam: the first
// misshapen tier count dies on a named plain Error (the
// shape only, never the value). A non-negative safe
// integer passes, however large: the grade is shape
// only, never a value ruling. A grade failure rides the
// read seam's standing fail-closed handling exactly (one
// context-failed "read" line through
// recordContextMeterFailure and a rethrow): per-record
// isolation is impossible here by arithmetic - a summand
// cannot be skipped without understating the measured
// context record - so the summaries surface the error
// instead of a false bucket. Torn lines keep their
// ignore contract (a line that does not parse was never
// a record).
export function assertContextMeterTierCounts(entry: ContextMeterEntry): void {
  if (!validCount(entry.systemChars)) throw Error("Context meter systemChars is not a non-negative integer");
  if (!validCount(entry.lawChars)) throw Error("Context meter lawChars is not a non-negative integer");
  if (!validCount(entry.recallChars)) throw Error("Context meter recallChars is not a non-negative integer");
  if (!validCount(entry.standingChars)) throw Error("Context meter standingChars is not a non-negative integer");
  if (!validCount(entry.summaryChars)) throw Error("Context meter summaryChars is not a non-negative integer");
  if (!validCount(entry.historyChars)) throw Error("Context meter historyChars is not a non-negative integer");
}

export function readContextMeters(root: string): ContextMeterEntry[] {
  const file = contextPath(root);
  let raw: string | null;
  try {
    raw = existsSync(file) ? readFileSync(file, "utf8") : null;
  } catch (error) {
    recordContextMeterFailure(root, "sam", "read", error);
    throw error;
  }
  if (raw === null) return [];
  try {
    return raw
      .split("\n")
      .filter(Boolean)
      .map(line => {
        try { return JSON.parse(line) as ContextMeterEntry; } catch { return null; }
      })
      .filter((x): x is ContextMeterEntry => x !== null && validCount(x.totalChars) && validCount(x.totalWords))
      .map(entry => { assertContextMeterTierCounts(entry); return entry; });
  } catch (error) {
    recordContextMeterFailure(root, "sam", "read", error);
    throw error;
  }
}

export interface ContextSummary {
  turns: number;
  totalChars: number;
  totalWords: number;
  avgTotalChars: number;
  avgTotalWords: number;
  maxTotalChars: number;
  systemChars: number;
  lawChars: number;
  recallChars: number;
  standingChars: number;
  summaryChars: number;
  historyChars: number;
  lastAt: string | null;
}

function summarize(entries: ContextMeterEntry[]): ContextSummary {
  const sum = (pick: (e: ContextMeterEntry) => number) => entries.reduce((n, e) => n + (pick(e) || 0), 0);
  const turns = entries.length;
  const totalChars = sum(e => e.totalChars);
  const totalWords = sum(e => e.totalWords);
  return {
    turns,
    totalChars,
    totalWords,
    avgTotalChars: turns ? Math.round(totalChars / turns) : 0,
    avgTotalWords: turns ? Math.round(totalWords / turns) : 0,
    maxTotalChars: entries.reduce((m, e) => Math.max(m, e.totalChars || 0), 0),
    systemChars: sum(e => e.systemChars),
    lawChars: sum(e => e.lawChars),
    recallChars: sum(e => e.recallChars),
    standingChars: sum(e => e.standingChars),
    summaryChars: sum(e => e.summaryChars),
    historyChars: sum(e => e.historyChars),
    lastAt: entries.reduce<string | null>((latest, e) => (!latest || e.at > latest ? e.at : latest), null),
  };
}

export function contextSummary(
  root: string,
  filter: { actor?: string; route?: string } = {},
): ContextSummary {
  return summarize(readContextMeters(root).filter(entry => {
    if (filter.actor && entry.actor !== filter.actor) return false;
    if (filter.route && entry.route !== filter.route) return false;
    return true;
  }));
}

function normalizeContextProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The ONE source for why a context summary cannot be filtered
 *  to this actor: the name is not in the profile registry
 *  ("sam", the implicit core profile, plus every registered
 *  agent), so no turn ever recorded context under it - yet the
 *  raw filter's honest answer for a name with no rows is a
 *  ZERO summary (0 turns, 0 chars, lastAt null), byte-identical
 *  in shape to a registered profile that genuinely recorded
 *  no turns: a folded typo ("DIP" for "dip", "Second Shift"
 *  for "second-shift") silently reports that the profile
 *  carried no context, ever, at the door the owner uses to
 *  read what context a profile's turns injected - the filter
 *  phantom's same direction as its usage-summary sibling,
 *  here over the context record itself (live proof
 *  2026-11-30: --actor DIP, nosuchprofile, and "Second Shift"
 *  all printed the zero summary exit 0 while exact dip holds
 *  7 turns / 163,461 chars). When exactly one valid profile
 *  matches the bad name folded for case and separators, the
 *  refusal names it. Null means the actor can be named.
 *  contextSummary itself stays permissive by design: internal
 *  callers name their actor by construction (or not at all),
 *  and a profile removed after turns were recorded under it
 *  leaves those turns readable at the store seam - it is NOT
 *  gated here. */
export function contextSummaryBlocker(root: string, actor: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(actor)) return null;
  const target = normalizeContextProfileName(actor ?? "");
  const matches = target ? names.filter(n => normalizeContextProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + actor + "\" in usage context filter. Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

/** The CLI context door's gated read: a GIVEN --actor
 *  resolves through contextSummaryBlocker FIRST and only a
 *  resolved name is read, so its zero summary then truly
 *  means that profile recorded no turns; no --actor still
 *  summarizes every profile, unchanged, and the --route
 *  filter rides raw as before (it names a turn fact, not a
 *  registry entry). A refused summary reads nothing and
 *  records nothing. */
export function findContextSummary(
  root: string,
  filter: { actor?: string; route?: string } = {},
): ContextSummary {
  if (filter.actor !== undefined) {
    const blocker = contextSummaryBlocker(root, filter.actor);
    if (blocker) throw new Error(blocker);
  }
  return contextSummary(root, filter);
}

/** Today's meter only (UTC date of `now`), mirroring
 *  usageToday: the all-time summary is a different number and
 *  must not be labeled as today. */
export function contextToday(root: string, now: Date = new Date()): ContextSummary {
  const day = now.toISOString().slice(0, 10);
  return summarize(readContextMeters(root).filter(entry => typeof entry.at === "string" && entry.at.slice(0, 10) === day));
}
