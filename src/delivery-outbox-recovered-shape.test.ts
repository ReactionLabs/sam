import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertDeliveryRecovered, deliverySummary, pendingDeliveries, readDeliveries, type DeliveryRecord,
} from "./delivery-outbox.js";
import { runHeartbeat } from "./heartbeat.js";

// Redelivery recovered grading (gap found 2026-12-05,
// hourly run 14:04 EST, proven in that run's research):
// the fold spreads each queued event's record straight
// into the folded DeliveryRecord and the delivered
// transition computes rec.recovered = !!event.recovered
// || rec.recovered, so a stored queued record's recovered
// rode in ungraded and a truthy non-boolean survived a
// delivered event whose own recovered was false. A
// stored pending record with recovered "yes" and a
// stored deliveredAt read deliverySummary recovered 1
// with delivered 0 - a delivery that never happened
// counted as a crash recovery - and after a delivered
// event with recovered:false the flag still read "yes".
// The recovery loop now grades every record's recovered
// beside its status, before the terminal skip, and
// isolates a grade failure per record: one
// heartbeat-failed line naming the field, no deliver
// call, no attempt mark, no settle - the record stays
// as stored and complains again next tick until the row
// is fixed. A valid flag passes and the record rides
// the standing path unchanged. The stored flag never
// enters the line: it is a stored value, not a shape
// fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-outbox-recovered-shape-"));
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
 *  shape a pre-grade record or a hand edit of the file leaves. */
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

test("delivery-outbox-recovered-shape: the grade dies named on every recovered that is not a boolean", () => {
  for (const bad of ["yes", "true", "", 1, 0, 42, null, undefined, { flag: true }, [true]]) {
    assert.throws(() => assertDeliveryRecovered(record({ recovered: bad })), /Delivery recovered is not a boolean/);
  }
});

test("delivery-outbox-recovered-shape: both booleans pass the grade", () => {
  for (const good of [true, false]) {
    assert.doesNotThrow(() => assertDeliveryRecovered(record({ recovered: good })));
  }
});

test("delivery-outbox-recovered-shape: a poisoned pending record is never delivered, never attempted, and complains every tick instead of counting as recovered", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ recovered: "yes", deliveredAt: past })]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    await runHeartbeat(root, deps(deliver));
    await runHeartbeat(root, deps(deliver));
    // Deliver was never called for the poisoned record:
    // the loop cannot state whether its flag is a real
    // recovery until the flag is a boolean shape.
    assert.deepEqual(calls, []);
    // The record stays exactly as stored: never settled,
    // never folded into a guessed flag.
    const after = readDeliveries(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].recovered, "yes" as unknown as boolean);
    assert.equal(after[0].status, "pending");
    assert.equal(pendingDeliveries(root).length, 1);
    // One heartbeat-failed line per tick naming the
    // field, and the stored value never enters the line.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 2);
    for (const line of failed) {
      assert.match(line.summary, /Heartbeat 'watch-one' failed: Delivery recovered is not a boolean/);
      assert.doesNotMatch(line.summary, /yes/);
    }
    // No delivery-failed line: no attempt ever happened,
    // so the attempt-shaped class stays clean.
    const deliveryFailed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "delivery-failed" });
    assert.equal(deliveryFailed.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-recovered-shape: a poisoned record does not block the good record queued behind it, and a terminal record with a poisoned flag complains instead of being skipped", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [
      record({ id: "11111111-2222-3333-4444-555555555555", jobName: "poisoned-watch", recovered: 1 }),
      record({ id: "66666666-7777-8888-9999-000000000000", jobName: "settled-watch", status: "delivered", recovered: "yes", deliveredAt: past }),
      record({ id: "22222222-3333-4444-5555-666666666666", jobName: "good-watch" }),
    ]);
    const calls: string[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    await runHeartbeat(root, deps(deliver));
    // Only the good pending record was delivered.
    assert.deepEqual(calls, ["a changed reply"]);
    const after = readDeliveries(root);
    const good = after.find((d) => d.jobName === "good-watch");
    assert.equal(good?.status, "delivered");
    // Both poisoned records complained, pending and
    // terminal alike: the summary counts recovered on
    // records of every status, so the grade runs before
    // the terminal skip.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 2);
    assert.ok(failed.some((l) => /Heartbeat 'poisoned-watch' failed: Delivery recovered is not a boolean/.test(l.summary)));
    assert.ok(failed.some((l) => /Heartbeat 'settled-watch' failed: Delivery recovered is not a boolean/.test(l.summary)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-recovered-shape: a valid terminal record is skipped silently and a valid pending record delivers and folds its summary counts as before", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [
      record({ id: "66666666-7777-8888-9999-000000000000", jobName: "settled-watch", status: "delivered", recovered: true, deliveredAt: past }),
      record({ id: "22222222-3333-4444-5555-666666666666", jobName: "good-watch" }),
    ]);
    const calls: string[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    await runHeartbeat(root, deps(deliver));
    assert.deepEqual(calls, ["a changed reply"]);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 0);
    // The summary's recovered count is now a count of
    // boolean flags only: the settled record's true flag
    // counts, and the good record's fresh delivery (its
    // queuedAt is two hours before the tick, so the
    // tick's own recovered verdict is true) counts too.
    const summary = deliverySummary(root);
    assert.equal(summary.delivered, 2);
    assert.equal(summary.recovered, 2);
    assert.equal(summary.pending, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
