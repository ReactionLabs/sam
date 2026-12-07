import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertDeliveryStatus, deliverySummary, pendingDeliveries, readDeliveries, type DeliveryRecord,
} from "./delivery-outbox.js";
import { runHeartbeat } from "./heartbeat.js";

// Redelivery status grading (gap found 2026-12-05,
// hourly run 07:04 EST, proven in that run's research):
// the fold casts each queued event's record straight to
// DeliveryRecord and every consumer keys on the folded
// status - pendingDeliveries filters status ===
// "pending", deliverySummary counts only the four exact
// statuses, and the tick's recovery loop only ever saw
// what pendingDeliveries returned. A stored status of
// "PENDING", 42, or "pendin" therefore read as silently
// absent: three records read back, pendingDeliveries 0,
// the summary all zeros, two ticks delivering nothing
// and writing no complaint - a delivery owed, invisible
// everywhere, removed by its own corruption from the
// very leg that grades a record's other fields. The
// recovery loop now iterates the full fold, grades every
// record's status first, and isolates a grade failure
// per record: one heartbeat-failed line naming the
// field, no deliver call, no attempt mark, no settle -
// the record stays as stored and complains again next
// tick until the row is fixed. A valid terminal status
// is skipped silently, exactly as the pending filter
// skipped it. The stored status never enters the line:
// it is a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-outbox-status-shape-"));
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

test("delivery-outbox-status-shape: the grade dies named on every status that is not one of the four known statuses", () => {
  for (const bad of ["PENDING", "Pending", "pendin", "pending ", "", 42, 0, null, undefined, true, false, { state: "pending" }, ["pending"]]) {
    assert.throws(() => assertDeliveryStatus(record({ status: bad })), /Delivery status is not a known delivery status/);
  }
});

test("delivery-outbox-status-shape: each of the four known statuses passes the grade", () => {
  for (const good of ["pending", "delivered", "suppressed", "failed"]) {
    assert.doesNotThrow(() => assertDeliveryStatus(record({ status: good })));
  }
});

test("delivery-outbox-status-shape: a poisoned record is never delivered, never attempted, and complains every tick instead of reading as absent", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ status: "PENDING" })]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    await runHeartbeat(root, deps(deliver));
    await runHeartbeat(root, deps(deliver));
    // Deliver was never called for the poisoned record:
    // the loop cannot state whether it is owed until its
    // status is a known shape.
    assert.deepEqual(calls, []);
    // The record stays exactly as stored: never settled,
    // never folded into a guessed state, it complains in
    // place. The pending filter still cannot see it -
    // that is the absence the grade now makes loud at
    // the tick instead of silent everywhere.
    const after = readDeliveries(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].status, "PENDING" as unknown as DeliveryRecord["status"]);
    assert.equal(pendingDeliveries(root).length, 0);
    assert.equal(deliverySummary(root).pending, 0);
    // One heartbeat-failed line per tick naming the
    // field, and the stored value never enters the line.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 2);
    for (const line of failed) {
      assert.match(line.summary, /Heartbeat 'watch-one' failed: Delivery status is not a known delivery status/);
      assert.doesNotMatch(line.summary, /PENDING/);
    }
    // No delivery-failed line: no attempt ever happened,
    // so the attempt-shaped class stays clean.
    const deliveryFailed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "delivery-failed" });
    assert.equal(deliveryFailed.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-status-shape: a poisoned record does not block the good record queued behind it, and a terminal record is skipped silently", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [
      record({ id: "11111111-2222-3333-4444-555555555555", jobName: "poisoned-watch", status: "pendin" }),
      record({ id: "66666666-7777-8888-9999-000000000000", jobName: "settled-watch", status: "delivered" }),
      record({ id: "77777777-8888-9999-0000-111111111111", jobName: "good-watch", status: "pending", attempts: 2 }),
    ]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    const result = await runHeartbeat(root, deps(deliver));
    // Only the good pending record is delivered; the
    // terminal record is not redelivered and draws no
    // complaint, exactly as the pending filter treated it.
    assert.deepEqual(calls, ["a changed reply"]);
    assert.ok(result.deliveries.delivered.includes("good-watch"));
    const after = readDeliveries(root);
    const good = after.find((d) => d.jobName === "good-watch");
    assert.equal(good?.status, "delivered");
    const settled = after.find((d) => d.jobName === "settled-watch");
    assert.equal(settled?.status, "delivered");
    const poisoned = after.find((d) => d.jobName === "poisoned-watch");
    assert.equal(poisoned?.status, "pendin" as unknown as DeliveryRecord["status"]);
    // Exactly one complaint, for the poisoned record
    // alone; the stored status never enters the line.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'poisoned-watch' failed: Delivery status is not a known delivery status/);
    assert.doesNotMatch(failed[0].summary, /pendin/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-status-shape: a record misshapen in status and channelId names the status grade first", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ status: 42, channelId: 42 })]);
    const calls: unknown[] = [];
    const deliver = async (channelId: string) => { calls.push(channelId); };
    await runHeartbeat(root, deps(deliver));
    assert.deepEqual(calls, []);
    // The grades run status, then channelId, then text,
    // then queuedAt, then attempts, so the one line per
    // tick names the status field - one record, one
    // complaint, never a pair of lines for a single
    // corrupt row, and no stored value in the line.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Delivery status is not a known delivery status/);
    assert.doesNotMatch(failed[0].summary, /42/);
    const after = readDeliveries(root);
    assert.equal(after[0].status, 42 as unknown as DeliveryRecord["status"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
