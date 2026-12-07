import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertDeliveryAttempts, pendingDeliveries, readDeliveries, type DeliveryRecord,
} from "./delivery-outbox.js";
import { runHeartbeat } from "./heartbeat.js";

// Redelivery attempts grading (gap found 2026-12-05,
// hourly run 06:04 EST, proven in that run's research):
// pendingDeliveries folds the stored outbox events
// straight to DeliveryRecord and the tick's recovery loop
// consumed the record's attempt count ungraded - the
// recovered verdict compares it, the fold increments it,
// and markAttemptFailed announces it and settles at the
// cap. A stored "abc" never settled (the fold
// string-concatenated it, "abc1", "abc11", ... and the
// cap comparison never fired), so the record redelivered
// forever while its delivery-failed lines lied about the
// attempt number; a stored 2.5 reported "attempt 3.5 of
// 5"; a stored "3" folded to "31" on delivery. The
// recovery loop now grades every pending record's
// attempts beside its channelId, text, and queuedAt
// before deliver and isolates a grade failure per
// record: one heartbeat-failed line naming the field, no
// deliver call, no attempt mark, no settle - the record
// stays pending and complains again next tick until the
// row is fixed. The count itself never enters the line:
// it is a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-outbox-attempts-shape-"));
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

test("delivery-outbox-attempts-shape: the grade dies named on every non-integer or negative attempts shape", () => {
  for (const bad of ["3", "abc", "", 2.5, -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, true, false, { count: 1 }, [1]]) {
    assert.throws(() => assertDeliveryAttempts(record({ attempts: bad })), /Delivery attempts is not a non-negative integer/);
  }
});

test("delivery-outbox-attempts-shape: a non-negative integer count passes the grade", () => {
  assert.doesNotThrow(() => assertDeliveryAttempts(record({ attempts: 0 })));
  assert.doesNotThrow(() => assertDeliveryAttempts(record({ attempts: 1 })));
  assert.doesNotThrow(() => assertDeliveryAttempts(record({ attempts: 4 })));
  // The grade is shape only, never a value ruling: 999 is
  // a whole count, and whether a count is plausible for a
  // pending record is not this seam's call.
  assert.doesNotThrow(() => assertDeliveryAttempts(record({ attempts: 999 })));
});

test("delivery-outbox-attempts-shape: a poisoned pending record is never delivered, never attempted, and complains every tick", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ attempts: "abc" })]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    await runHeartbeat(root, deps(deliver));
    await runHeartbeat(root, deps(deliver));
    // Deliver was never called for the poisoned record: its
    // recovered verdict and its next attempt number could
    // not be stated honestly.
    assert.deepEqual(calls, []);
    // The record stays pending with its stored count
    // untouched: it is never settled at the cap and never
    // folded into a concatenated lie, it complains in place.
    const after = readDeliveries(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].status, "pending");
    assert.equal(after[0].attempts, "abc" as unknown as number);
    assert.equal(pendingDeliveries(root).length, 1);
    // One heartbeat-failed line per tick naming the field,
    // and the stored value never enters the line.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 2);
    for (const line of failed) {
      assert.match(line.summary, /Heartbeat 'watch-one' failed: Delivery attempts is not a non-negative integer/);
      assert.doesNotMatch(line.summary, /abc/);
    }
    // No delivery-failed line: no attempt ever happened, so
    // the attempt-shaped class stays clean.
    const deliveryFailed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "delivery-failed" });
    assert.equal(deliveryFailed.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-attempts-shape: a poisoned record does not block the good record queued behind it", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [
      record({ id: "11111111-2222-3333-4444-555555555555", jobName: "poisoned-watch", attempts: 2.5 }),
      record({ id: "66666666-7777-8888-9999-000000000000", jobName: "good-watch", attempts: 2 }),
    ]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    const result = await runHeartbeat(root, deps(deliver));
    assert.deepEqual(calls, ["a changed reply"]);
    assert.ok(result.deliveries.delivered.includes("good-watch"));
    // The good record's whole count still reads recovered
    // (attempts > 0), exactly as before the grade existed,
    // and its fold increments to a whole 3 on delivery.
    assert.ok(result.deliveries.recovered.includes("good-watch"));
    const after = readDeliveries(root);
    const good = after.find((d) => d.jobName === "good-watch");
    assert.equal(good?.status, "delivered");
    assert.equal(good?.attempts, 3);
    const poisoned = after.find((d) => d.jobName === "poisoned-watch");
    assert.equal(poisoned?.status, "pending");
    assert.equal(poisoned?.attempts, 2.5);
    // The stored count never enters the complaint line.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.doesNotMatch(failed[0].summary, /2\.5/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-attempts-shape: a record misshapen in queuedAt and attempts names the queuedAt grade first", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ queuedAt: 42, attempts: "abc" })]);
    const calls: unknown[] = [];
    const deliver = async (channelId: string) => { calls.push(channelId); };
    await runHeartbeat(root, deps(deliver));
    assert.deepEqual(calls, []);
    // The grades run channelId, then text, then queuedAt,
    // then attempts, so the one line per tick names the
    // queuedAt field - one record, one complaint, never a
    // pair of lines for a single corrupt row.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Delivery queuedAt is not a valid timestamp/);
    const after = readDeliveries(root);
    assert.equal(after[0].status, "pending");
    assert.equal(after[0].attempts, "abc" as unknown as number);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
