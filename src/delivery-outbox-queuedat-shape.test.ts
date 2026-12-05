import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertDeliveryQueuedAt, pendingDeliveries, readDeliveries, type DeliveryRecord,
} from "./delivery-outbox.js";
import { runHeartbeat } from "./heartbeat.js";

// Redelivery queuedAt grading (gap found 2026-12-05,
// hourly run 05:04 EST, proven in that run's research):
// pendingDeliveries folds the stored outbox events straight
// to DeliveryRecord and the tick's recovery loop computed
// the record's recovered verdict from
// Date.parse(pending.queuedAt) ungraded. Date.parse coerces
// whatever it is handed - a stored number 42 parses as the
// year 2042, an unparseable string or null parses as NaN -
// and every one of those reads as "not recovered", so a
// record that was in truth queued before a crash and
// redelivered was delivered and ledgered as a fresh
// delivery, with no complaint anywhere. The recovery loop
// now grades every pending record's queuedAt beside its
// channelId and text before deliver and isolates a grade
// failure per record: one heartbeat-failed line naming the
// field, no deliver call, no attempt mark, no settle - the
// record stays pending and complains again next tick until
// the row is fixed. The stamp itself never enters the line:
// it is a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-outbox-queuedat-shape-"));
}

const past = new Date(Date.now() - 2 * 3600 * 1000).toISOString();

function record(over: Record<string, unknown> = {}): DeliveryRecord {
  return {
    id: "11111111-2222-3333-4444-555555555555", jobId: "j1", jobName: "watch-one",
    profile: "trading", channelId: "chan-1", text: "a changed reply", queuedAt: past,
    status: "pending", attempts: 0, recovered: false, deliveredAt: null, reason: null,
    ...over,
  } as DeliveryRecord;
}

/** Write queued records straight into the outbox ledger, the
 *  shape a pre-queue record or a hand edit of the file leaves. */
function seedOutbox(root: string, records: DeliveryRecord[]): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "delivery-outbox.jsonl"),
    records.map((r) => JSON.stringify({ type: "queued", at: r.queuedAt, record: r })).join("\n") + "\n");
}

function deps(deliver: (channelId: string, text: string) => Promise<void>) {
  return {
    ensureChat: async () => "hb-chat",
    runTurn: async () => "quiet",
    deliver,
  };
}

test("delivery-outbox-queuedat-shape: the grade dies named on every non-string or unparseable queuedAt shape", () => {
  for (const bad of [42, true, false, 0, null, undefined, { at: "then" }, ["then"], "not-a-date", ""]) {
    assert.throws(() => assertDeliveryQueuedAt(record({ queuedAt: bad })), /Delivery queuedAt is not a valid timestamp/);
  }
});

test("delivery-outbox-queuedat-shape: a parseable string stamp passes the grade", () => {
  assert.doesNotThrow(() => assertDeliveryQueuedAt(record({ queuedAt: past })));
  assert.doesNotThrow(() => assertDeliveryQueuedAt(record({ queuedAt: new Date().toISOString() })));
  // The grade is shape plus parseability, never a value
  // ruling: "42" parses as a real, if odd, date, and
  // whether a stamp is plausible is not this seam's call.
  assert.doesNotThrow(() => assertDeliveryQueuedAt(record({ queuedAt: "42" })));
});

test("delivery-outbox-queuedat-shape: a poisoned pending record is never delivered, never attempted, and complains every tick", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ queuedAt: 42 })]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    await runHeartbeat(root, deps(deliver));
    await runHeartbeat(root, deps(deliver));
    // Deliver was never called for the poisoned record: its
    // recovered verdict could not be stated honestly.
    assert.deepEqual(calls, []);
    // The record stays pending with zero attempts: it is
    // never settled at the cap, it complains in place.
    const after = readDeliveries(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].status, "pending");
    assert.equal(after[0].attempts, 0);
    assert.equal(pendingDeliveries(root).length, 1);
    // One heartbeat-failed line per tick naming the field,
    // and the stored value never enters the line.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 2);
    for (const line of failed) {
      assert.match(line.summary, /Heartbeat 'watch-one' failed: Delivery queuedAt is not a valid timestamp/);
      assert.doesNotMatch(line.summary, /42/);
    }
    // No delivery-failed line: no attempt ever happened, so
    // the attempt-shaped class stays clean.
    const deliveryFailed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "delivery-failed" });
    assert.equal(deliveryFailed.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-queuedat-shape: a poisoned record does not block the good record queued behind it", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [
      record({ id: "11111111-2222-3333-4444-555555555555", jobName: "poisoned-watch", queuedAt: "not-a-date" }),
      record({ id: "66666666-7777-8888-9999-000000000000", jobName: "good-watch", queuedAt: past }),
    ]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    const result = await runHeartbeat(root, deps(deliver));
    assert.deepEqual(calls, ["a changed reply"]);
    assert.ok(result.deliveries.delivered.includes("good-watch"));
    // The good record's past stamp still reads recovered,
    // exactly as before the grade existed.
    assert.ok(result.deliveries.recovered.includes("good-watch"));
    const after = readDeliveries(root);
    assert.equal(after.find((d) => d.jobName === "good-watch")?.status, "delivered");
    const poisoned = after.find((d) => d.jobName === "poisoned-watch");
    assert.equal(poisoned?.status, "pending");
    assert.equal(poisoned?.attempts, 0);
    // The stored stamp never enters the complaint line.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.doesNotMatch(failed[0].summary, /not-a-date/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-queuedat-shape: a record misshapen in text and queuedAt names the text grade first", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ text: 42, queuedAt: 42 })]);
    const calls: unknown[] = [];
    const deliver = async (channelId: string) => { calls.push(channelId); };
    await runHeartbeat(root, deps(deliver));
    assert.deepEqual(calls, []);
    // The grades run channelId, then text, then queuedAt,
    // so the one line per tick names the text field - one
    // record, one complaint, never a pair of lines for a
    // single corrupt row.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Delivery text is not a string/);
    const after = readDeliveries(root);
    assert.equal(after[0].status, "pending");
    assert.equal(after[0].attempts, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
