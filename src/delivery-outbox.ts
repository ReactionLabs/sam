import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readActivity, recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";

// Durable delivery outbox (Phase C item 1): the delivery ledger the
// plan asks for. Before this, a changed heartbeat reply with a
// channel was delivered inline inside the tick - if the process
// died between the reply and the send, the delivery was simply
// gone; heartbeats.jsonl is an audit log, not a queue, and the S5
// worthiness ledger records assessments, not delivery state.
//
// The outbox is an append-only event log (.sam/delivery-outbox.jsonl)
// folded to the latest state per delivery: queued BEFORE any send
// is attempted, then delivered / attempt-failed / suppressed events
// as the tick works it. A delivery still pending when a later tick
// starts is redelivered and its delivered event is marked
// recovered:true - at-least-once, with crash redeliveries visible
// as recovered instead of looking like fresh news. Suppression by
// the worthiness gate is a terminal state recorded here too, so
// one ledger answers "did SAM tell me, and if not, why not".

export interface DeliveryRecord {
  id: string; jobId: string; jobName: string; profile: string;
  channelId: string; text: string; queuedAt: string;
  status: "pending" | "delivered" | "suppressed" | "failed";
  attempts: number; recovered: boolean; deliveredAt: string | null;
  reason: string | null;
}
type OutboxEvent =
  | { type: "queued"; at: string; record: DeliveryRecord }
  | { type: "delivered" | "attempt-failed" | "suppressed" | "failed"; at: string; id: string; reason?: string; recovered?: boolean };

const MAX_ATTEMPTS = 5;

function outboxPath(root: string): string { return join(resolve(root), ".sam", "delivery-outbox.jsonl"); }

function append(root: string, event: OutboxEvent): void {
  mkdirSync(join(resolve(root), ".sam"), { recursive: true });
  appendFileSync(outboxPath(root), JSON.stringify(event) + "\n", { mode: 0o600 });
}

// Outbox ledger failure visibility (gap found 2026-11-13, hourly
// run 20:04): both touches of this ledger were unguarded, so a
// dead append threw out of whichever caller held it - a queue
// failure lost a changed reply's only durable record, a
// markDelivered failure threw inside the send's own try and
// reclassified a delivery that HAD happened as a failed attempt,
// a markAttemptFailed failure threw out of the failure handler
// itself - and a dead read threw raw out of the heartbeat legs,
// status, and the CLI, when folding it to [] would have read as
// "no deliveries owed" while owed updates sat unredelivered.
// The house contract, split by what each append records: the
// READ fails closed (one line, then the rethrow - the
// session-caps / usage precedent) and the QUEUE append fails
// closed with it (the goldfish precedent: the append IS the
// record, an unrecorded queue is a delivery owed that nobody
// can prove was owed), while the TRANSITION appends (delivered
// / attempt-failed / suppressed) never throw and never
// reclassify the send, attempt, or hold that already happened
// (the verification / code-writes precedent) - they ledger one
// line and report whether the record landed. Summaries carry
// the verbatim reason collapsed and capped, never the delivery
// text.
export function outboxFailureSummary(phase: "append" | "read", label: string, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Delivery outbox " + phase + " failed for " + label + ": " + clean).slice(0, 200);
}

/**
 * The reason a outbox-failed line carries (census sprint
 * 2026-11-17): recordOutboxFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function outboxFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordOutboxFailure(root: string, actor: string, phase: "append" | "read", label: string, error: unknown): void {
  const reason = outboxFailureReason(error);
  recordActivity(root, actor, "outbox-failed", outboxFailureSummary(phase, label, reason));
}

// A transition append: never throws, ledgers one line on
// failure, returns whether the event landed.
function appendTransition(root: string, event: OutboxEvent, actor: string, label: string): boolean {
  try {
    append(root, event);
    return true;
  } catch (error) {
    recordOutboxFailure(root, actor, "append", label, error);
    return false;
  }
}

// The queue append: ledgers one line on failure, then rethrows
// exactly - no record, no delivery silently owed.
function appendQueue(root: string, event: OutboxEvent, actor: string, label: string): void {
  try {
    append(root, event);
  } catch (error) {
    recordOutboxFailure(root, actor, "append", label, error);
    throw error;
  }
}

export function readDeliveries(root: string): DeliveryRecord[] {
  const path = outboxPath(root);
  // The read seam fails closed (gap above): a dead read ledgers
  // ONE outbox-failed line (actor sam, the reader is the system)
  // and rethrows exactly, so pendingDeliveries, deliverySummary,
  // and the CLI surface the error instead of a false "nothing
  // owed". An absent ledger still reads [] - a fresh install
  // genuinely owes nothing - and per-line torn parsing stays
  // forgiving; only the filesystem touch is guarded.
  let raw: string | null;
  try {
    raw = existsSync(path) ? readFileSync(path, "utf8") : null;
  } catch (error) {
    recordOutboxFailure(root, "sam", "read", "ledger", error);
    throw error;
  }
  if (raw === null) return [];
  const byId = new Map<string, DeliveryRecord>();
  const order: string[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let event: OutboxEvent;
    try { event = JSON.parse(line) as OutboxEvent; } catch { continue; }
    if (event.type === "queued") {
      if (!byId.has(event.record.id)) order.push(event.record.id);
      byId.set(event.record.id, { ...event.record });
      continue;
    }
    const rec = byId.get(event.id);
    if (!rec) continue;
    if (event.type === "delivered") { rec.status = "delivered"; rec.deliveredAt = event.at; rec.attempts += 1; rec.recovered = !!event.recovered || rec.recovered; rec.reason = null; }
    else if (event.type === "attempt-failed") { rec.attempts += 1; rec.reason = event.reason ?? "delivery failed"; if (rec.attempts >= MAX_ATTEMPTS) rec.status = "failed"; }
    else if (event.type === "suppressed") { rec.status = "suppressed"; rec.reason = event.reason ?? "held by the worthiness gate"; }
    else if (event.type === "failed") { rec.status = "failed"; rec.reason = event.reason ?? "delivery failed"; }
  }
  return order.map(id => byId.get(id) as DeliveryRecord);
}

export function queueDelivery(root: string, input: { jobId: string; jobName: string; profile: string; channelId: string; text: string }): DeliveryRecord {
  const record: DeliveryRecord = {
    id: randomUUID(), jobId: input.jobId, jobName: input.jobName, profile: input.profile,
    channelId: input.channelId, text: input.text, queuedAt: new Date().toISOString(),
    status: "pending", attempts: 0, recovered: false, deliveredAt: null, reason: null,
  };
  appendQueue(root, { type: "queued", at: record.queuedAt, record }, input.profile, "queued delivery for heartbeat '" + input.jobName + "'");
  return record;
}

export function markDelivered(root: string, id: string, recovered: boolean): boolean {
  // The send already happened: a dead append must never throw
  // back into the send's try and reclassify it as a failed
  // attempt. The record stays pending (at-least-once redelivery
  // is the outbox's own design) and the failure line names the
  // true seam, so the duplicate-delivery risk is countable.
  return appendTransition(root, { type: "delivered", at: new Date().toISOString(), id, recovered }, "sam", "delivered event for delivery " + id.slice(0, 8));
}
export function markAttemptFailed(root: string, id: string, reason: string): { attempts: number; settled: boolean } {
  // The fold settles a record when its attempts reach the cap, so
  // the caller needs to know whether THIS attempt was the terminal
  // one: before this return, a delivery that gave up after 5
  // attempts was announced nowhere - the record simply stopped
  // being pending (gap found 2026-11-13, hourly run 06:04). The
  // count comes from the pre-append fold, exactly the state the
  // appended event will produce.
  // The pre-append fold rides the guarded read: a dead read
  // stands on its own outbox-failed:read line (the read seam
  // already ledgered it) and the count reads as unknown (0) -
  // never a second, mislabeled line for the same touch. The
  // append itself is a transition: the failed attempt already
  // happened, so a dead append ledgers once and never throws
  // out of the caller's failure handler.
  let before: DeliveryRecord | undefined;
  try { before = readDeliveries(root).find(d => d.id === id); } catch { before = undefined; }
  const attempts = before ? before.attempts + 1 : 0;
  const settled = !!before && before.status === "pending" && attempts >= MAX_ATTEMPTS;
  appendTransition(root, { type: "attempt-failed", at: new Date().toISOString(), id, reason: String(reason).slice(0, 200) },
    before ? before.profile : "sam",
    before ? "attempt-failed event for heartbeat '" + before.jobName + "'" : "attempt-failed event for delivery " + id.slice(0, 8));
  return { attempts, settled };
}
export function markSuppressed(root: string, id: string, reason: string): boolean {
  // The worthiness hold already happened and is ledgered by the
  // caller: a dead append never throws it away - it ledgers one
  // line and the record stays pending, visibly, instead of the
  // hold vanishing with the throw.
  return appendTransition(root, { type: "suppressed", at: new Date().toISOString(), id, reason }, "sam", "suppressed event for delivery " + id.slice(0, 8));
}
export function pendingDeliveries(root: string): DeliveryRecord[] {
  return readDeliveries(root).filter(d => d.status === "pending");
}

// Redelivery channel shape grading (gap found 2026-12-05,
// hourly run 03:04 EST): the fold above casts each stored
// event's record straight to DeliveryRecord, and the
// heartbeat tick's recovery loop used to hand
// pending.channelId to deliver ungraded, so a record queued
// before the job-side channelId grade existed (hourly run
// 02:04), or left by a hand edit of the outbox file itself,
// reached the channel send raw: deliverToChannel threw
// "Delivery channel not found: 42" (the stored VALUE echoed
// into the ledger), the failure ledgered as an ordinary
// delivery attempt, and at the attempt cap the record
// settled FAILED - store corruption buried as a flaky
// channel. The recovery loop now grades every pending
// record through this seam before deliver: a stored
// channelId that is not a string dies on this named plain
// Error (the shape only, never the value). Null is
// misshapen here, unlike the job field: a queued record
// exists only because a channel delivery was owed, so
// channel-less is not a legal shape for a record. A string
// channelId naming no registered channel keeps the
// standing deliverToChannel refusal and the ordinary
// attempt path - a value problem, not a shape problem.
export function assertDeliveryChannelId(record: DeliveryRecord): void {
  if (typeof record.channelId !== "string") throw Error("Delivery channelId is not a string");
}

// Redelivery text shape grading (gap found 2026-12-05,
// hourly run 04:04 EST): the same recovery loop handed
// pending.text to deliver ungraded, and text is the payload
// itself - the other argument of the same send. A record
// queued before the queue existed, or left by a hand edit
// of the outbox file, carried a non-string text into the
// channel send raw: the send rejected it (the Telegram API
// takes a string text), each failure ledgered as an
// ordinary delivery attempt, and at the attempt cap the
// record settled FAILED - store corruption buried as a
// flaky channel, one field over from the channelId grade
// above. The recovery loop now grades every pending
// record's text beside its channelId before deliver: a
// stored text that is not a string dies on this named
// plain Error (the shape only, never the value - the text
// is the person's reply and never enters a refusal). Null
// is misshapen here, as with the channelId: a queued
// record exists only because a reply was owed, so
// text-less is not a legal shape for a record. An empty
// string is a string and passes - the grade is shape only.
export function assertDeliveryText(record: DeliveryRecord): void {
  if (typeof record.text !== "string") throw Error("Delivery text is not a string");
}

// Redelivery queuedAt grading (gap found 2026-12-05,
// hourly run 05:04 EST): the same recovery loop computed
// the record's recovered verdict from
// Date.parse(pending.queuedAt) ungraded, and Date.parse
// coerces whatever it is handed - a stored number 42
// parses as the year 2042, an unparseable string or null
// parses as NaN, and every one of those reads as "not
// recovered", so a record that was in truth queued before
// a crash and redelivered (the at-least-once leg's whole
// signal) was delivered and ledgered as a fresh delivery,
// and the recovered counts folded from that flag were
// wrong for that record forever. The recovery loop now
// grades every pending record's queuedAt beside its
// channelId and text before deliver: a stored queuedAt
// that is not a string, or does not parse to a finite
// time, dies on this named plain Error (the shape only,
// never the value). Null is misshapen here, as with the
// other fields: queueDelivery writes toISOString() by
// construction, so a queued record exists only with a
// real queue stamp. A parseable string passes, "42"
// included (it parses as a real, if odd, date) - the
// grade is shape plus parseability, never a value
// ruling; whether a stamp is plausible is not this
// seam's call.
export function assertDeliveryQueuedAt(record: DeliveryRecord): void {
  if (typeof record.queuedAt !== "string" || !Number.isFinite(Date.parse(record.queuedAt))) throw Error("Delivery queuedAt is not a valid timestamp");
}

// Redelivery attempts grading (gap found 2026-12-05,
// hourly run 06:04 EST): the same recovery loop reads the
// record's attempt count ungraded - the recovered verdict
// compares it (pending.attempts > 0), the fold increments
// it (rec.attempts += 1), and markAttemptFailed announces
// it in every delivery-failed line ("attempt N of 5") and
// settles the record at the cap. A misshapen stored count
// corrupts all three at once: a string "abc" never
// settles (the fold concatenates, "abc1", "abc11", ...
// and the >= cap comparison against a string never
// fires), so the record redelivers forever while its
// delivery-failed lines lie about the attempt number; a
// fraction 2.5 reports "attempt 3.5 of 5"; a string "3"
// folds to "31" on delivery. The recovery loop now
// grades every pending record's attempts beside its
// channelId, text, and queuedAt before deliver: a stored
// attempts that is not a non-negative integer dies on
// this named plain Error (the shape only, never the
// value). queueDelivery writes 0 by construction and the
// fold adds exactly 1 per delivered / attempt-failed
// event, so a stored record exists only with a whole
// count of attempts already made - a string, a fraction,
// a negative, NaN, null, a boolean, or an object is
// misshapen here. A non-negative integer passes, 999
// included: the grade is shape only, never a value
// ruling; whether a count is plausible for a pending
// record is not this seam's call.
export function assertDeliveryAttempts(record: DeliveryRecord): void {
  if (typeof record.attempts !== "number" || !Number.isInteger(record.attempts) || record.attempts < 0) throw Error("Delivery attempts is not a non-negative integer");
}

// Redelivery status grading (gap found 2026-12-05, hourly
// run 07:04 EST): the fold above casts each queued event's
// record straight to DeliveryRecord, and every consumer
// keys on the folded status - pendingDeliveries filters
// status === "pending", deliverySummary counts only the
// four exact statuses, and the tick's recovery loop only
// ever saw what pendingDeliveries returned. A stored
// status carried as anything else (a folded "PENDING", a
// typo "pendin", a number, null) therefore read as
// silently absent: the record was never redelivered (it
// is not pending), never counted (it matches no summary
// bucket), and never complained about (the recovery loop
// grades only pending records, so a misshapen status
// removed the record from the very leg that would grade
// its other fields) - a delivery owed, invisible
// everywhere. The fold's own transitions are safe (a
// delivered / attempt-failed / suppressed / failed event
// overwrites the folded status deterministically), so
// only a queued record with no transition event yet can
// carry a misshapen status into the fold - exactly the
// crash-redelivery case the leg exists for. The recovery
// loop now iterates the full fold and grades every
// record's status FIRST through this seam: a stored
// status that is not exactly one of the four known
// statuses dies on this named plain Error (the shape
// only, never the value). queueDelivery writes "pending"
// by construction and the fold writes the other three, so
// a stored record exists only with one of the four - a
// folded case, a typo, a non-string, or null is
// misshapen here. A valid terminal status passes and is
// skipped silently by the loop, exactly as
// pendingDeliveries skipped it; a valid "pending" passes
// and rides the four standing grades unchanged.
export function assertDeliveryStatus(record: DeliveryRecord): void {
  if (record.status !== "pending" && record.status !== "delivered" && record.status !== "suppressed" && record.status !== "failed") throw Error("Delivery status is not a known delivery status");
}

// Redelivery recovered grading (gap found 2026-12-05,
// hourly run 14:04 EST): the fold above spreads each
// queued event's record straight into the folded
// DeliveryRecord, and the delivered transition computes
// rec.recovered = !!event.recovered || rec.recovered, so
// a stored queued record's recovered rides the fold
// ungraded and a truthy non-boolean survives a delivered
// event whose own recovered is false. Every consumer
// trusts it as a boolean: deliverySummary counts
// d.deliveredAt && d.recovered as the recovered count
// (the outbox scorecard's Recovered line and the status
// payload fold the same summary), and the record dumps
// print it raw - a stored "yes" beside a stored
// deliveredAt on a record still pending counted as a
// recovered delivery that never happened, and stayed
// counted after a fresh (recovered:false) delivery.
// The recovery loop now grades every record's recovered
// beside its status, before the terminal skip (the
// status grade's placement, because the summary counts
// recovered on records of every status): a stored
// recovered that is not a boolean dies on this named
// plain Error (the shape only, never the value).
// queueDelivery writes false by construction and the
// fold writes only booleans, so a stored record exists
// only with a boolean flag - a string, a number, null,
// or an object is misshapen here. True and false both
// pass, however plausible: the grade is shape only,
// never a ruling on whether this delivery truly was a
// crash recovery.
export function assertDeliveryRecovered(record: DeliveryRecord): void {
  if (typeof record.recovered !== "boolean") throw Error("Delivery recovered is not a boolean");
}
export function deliverySummary(root: string): { pending: number; delivered: number; suppressed: number; failed: number; recovered: number } {
  const all = readDeliveries(root);
  return {
    pending: all.filter(d => d.status === "pending").length,
    delivered: all.filter(d => d.status === "delivered").length,
    suppressed: all.filter(d => d.status === "suppressed").length,
    failed: all.filter(d => d.status === "failed").length,
    recovered: all.filter(d => d.deliveredAt && d.recovered).length,
  };
}

/**
 * The outbox as a plain-text scorecard (daily-measurement
 * wiring, 2026-11-18, the measured-proof series' census
 * tail): the worthiness scorecard trends the gate's
 * verdicts, but nothing trended the queue's outcomes - a
 * delivery the gate approved can still fail to send, sit
 * pending across ticks, land recovered, or settle failed,
 * and the only surfaces were the brief's needs-you section
 * (its job is not installed) and the JSON record dump.
 * Counts are the only facts here: no stamp, no delivery
 * text, no job name, no channel id, no reason - so a day
 * nothing moves is byte-identical and P3-silent, and the
 * first pending, recovered, or failed delivery is the
 * news. A pure read over the same fold deliverySummary
 * performs: it creates nothing, sends nothing, retries
 * nothing, and settles nothing - redelivery rides the
 * heartbeat tick exactly as before.
 */
export function outboxScorecardText(root: string): string {
  const summary = deliverySummary(root);
  const owed = summary.pending + summary.failed;
  const lines: string[] = [];
  lines.push("Delivery outbox: " + (owed > 0 ? "attention" : "clear"));
  lines.push("Pending: " + String(summary.pending));
  lines.push("Delivered: " + String(summary.delivered));
  lines.push("Suppressed: " + String(summary.suppressed));
  lines.push("Failed: " + String(summary.failed));
  lines.push("Recovered: " + String(summary.recovered));
  lines.push("Note: counts only - the scorecard never sends, retries, or settles a delivery; redelivery rides the heartbeat tick");
  return lines.join("\n");
}

// The outbox failed history scorecard (2026-11-22, the
// measured-proof series): every failed touch of the
// delivery outbox ledgers one "outbox-failed" line through
// the ONE writer outboxFailureSummary (recordOutboxFailure
// rides it for both phases), and self-work ranks the class
// as a defect - but the shape was never folded, so how
// often the durable record every changed channel delivery
// passes through failed to land or to read back was
// invisible in aggregate. The outbox scorecard above folds
// the outbox STORE's records, not these ledger lines (the
// delivery-failed precedent: the channel failure class got
// its own history fold beside the store's surfaces). The
// outbox ledger is append-only, so a failed append leaves
// no other surface, and a failed read fails closed with a
// rethrow - these ledger lines are the only count either
// failure ever gets. A recorded failure is itself the
// signal, so the verdict is attention when any failure was
// ever recorded or any line is unparseable, else clear
// (the team-messages-failed precedent, the same phase /
// label shape). This text folds the whole ledger's
// outbox-failed lines to counts only, on ONE line: the
// append count, the read count, the distinct-label count
// as a number only, and the total. No stamp, no actor, no
// label, no job name, no delivery id, and no verbatim
// reason enters the text: the label and the reason are
// consumed by the fold and never printed. The writer caps
// its own line at 200 chars, so the stored shape is the
// writer's shape alone (the ledger's 300-char cap never
// binds past it); a label long enough to push the reason
// separator past the cap folds as unparseable rather than
// as a guessed count, and a capped reason still parses
// from its head. A summary matching the fixed shape with
// an empty or whitespace reason matches nothing: it counts
// toward the total and the unparseable count only, and is
// never printed. A pure read: it creates nothing, sends
// nothing, retries nothing, and settles nothing - the
// ledger and the outbox seams are untouched beyond riding
// their writer.
export function parseOutboxFailedSummary(summary: string): { phase: "append" | "read"; label: string } | null {
  const m = /^Delivery outbox (append|read) failed for (.+?): (.+)$/.exec(summary);
  if (!m) return null;
  const phase = m[1] as "append" | "read";
  const label = m[2] ?? "";
  const reason = m[3] ?? "";
  if (!reason.trim()) return null;
  if (phase === "read") {
    return label === "ledger" ? { phase, label } : null;
  }
  const labelShape = /^(?:queued delivery for heartbeat '.+'|attempt-failed event for heartbeat '.+'|(?:delivered|attempt-failed|suppressed) event for delivery [0-9a-f]{8})$/;
  return labelShape.test(label) ? { phase, label } : null;
}
export function outboxFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "outbox-failed" });
  let append = 0;
  let read = 0;
  let unparseable = 0;
  const labels = new Set<string>();
  for (const line of lines) {
    const parsed = parseOutboxFailedSummary(line.summary);
    if (parsed) {
      if (parsed.phase === "append") append += 1; else read += 1;
      labels.add(parsed.label);
      continue;
    }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Outbox failed history: " + (append + read > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(append) + " append");
  parts.push(String(read) + " read");
  parts.push(String(labels.size) + " distinct labels");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}
