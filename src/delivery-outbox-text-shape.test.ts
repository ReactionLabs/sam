import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertDeliveryText, pendingDeliveries, readDeliveries, type DeliveryRecord,
} from "./delivery-outbox.js";
import { runHeartbeat } from "./heartbeat.js";

// Redelivery text shape grading (gap found 2026-12-05,
// hourly run 04:04 EST, proven in that run's research):
// pendingDeliveries folds the stored outbox events straight
// to DeliveryRecord and the tick's recovery loop handed
// pending.text to deliver ungraded, so a record queued
// before the queue existed, or left by a hand edit of the
// outbox file, reached the channel send raw - the send
// rejected the non-string payload (the Telegram API takes a
// string text), each failure ledgered as an ordinary
// delivery attempt, and at the attempt cap the record
// settled FAILED: store corruption buried as a flaky
// channel, one field over from the channelId grade. The
// recovery loop now grades every pending record's text
// beside its channelId before deliver and isolates a grade
// failure per record: one heartbeat-failed line naming the
// field, no deliver call, no attempt mark, no settle - the
// record stays pending and complains again next tick until
// the row is fixed. The text itself never enters the line:
// it is the person's reply, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-outbox-text-shape-"));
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

test("delivery-outbox-text-shape: the grade dies named on every non-string text shape", () => {
  for (const bad of [42, true, false, 0, null, undefined, { body: "news" }, ["news"]]) {
    assert.throws(() => assertDeliveryText(record({ text: bad })), /Delivery text is not a string/);
  }
});

test("delivery-outbox-text-shape: a string text passes the grade, the empty string included", () => {
  assert.doesNotThrow(() => assertDeliveryText(record({ text: "a changed reply" })));
  // The grade is a shape grade only: an empty string is a
  // string, and whether an empty reply should have been
  // queued at all is the queue's ruling, not this seam's.
  assert.doesNotThrow(() => assertDeliveryText(record({ text: "" })));
});

test("delivery-outbox-text-shape: a poisoned pending record is never delivered, never attempted, and complains every tick", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ text: 42 })]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    await runHeartbeat(root, deps(deliver));
    await runHeartbeat(root, deps(deliver));
    // Deliver was never called with the stored value.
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
      assert.match(line.summary, /Heartbeat 'watch-one' failed: Delivery text is not a string/);
      assert.doesNotMatch(line.summary, /42/);
    }
    // No delivery-failed line: no attempt ever happened, so
    // the attempt-shaped class stays clean.
    const deliveryFailed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "delivery-failed" });
    assert.equal(deliveryFailed.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-text-shape: a poisoned record does not block the good record queued behind it", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [
      record({ id: "11111111-2222-3333-4444-555555555555", jobName: "poisoned-watch", text: 42 }),
      record({ id: "66666666-7777-8888-9999-000000000000", jobName: "good-watch", text: "real news" }),
    ]);
    const calls: unknown[] = [];
    const deliver = async (_channelId: string, text: string) => { calls.push(text); };
    const result = await runHeartbeat(root, deps(deliver));
    assert.deepEqual(calls, ["real news"]);
    assert.ok(result.deliveries.delivered.includes("good-watch"));
    assert.ok(result.deliveries.recovered.includes("good-watch"));
    const after = readDeliveries(root);
    assert.equal(after.find((d) => d.jobName === "good-watch")?.status, "delivered");
    const poisoned = after.find((d) => d.jobName === "poisoned-watch");
    assert.equal(poisoned?.status, "pending");
    assert.equal(poisoned?.attempts, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delivery-outbox-text-shape: a record misshapen in both fields names the channelId grade first", async () => {
  const root = scratch();
  try {
    seedOutbox(root, [record({ channelId: 42, text: 42 })]);
    const calls: unknown[] = [];
    const deliver = async (channelId: string) => { calls.push(channelId); };
    await runHeartbeat(root, deps(deliver));
    assert.deepEqual(calls, []);
    // The grades run channelId first, so the one line per
    // tick names that field - one record, one complaint,
    // never a pair of lines for a single corrupt row.
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Delivery channelId is not a string/);
    const after = readDeliveries(root);
    assert.equal(after[0].status, "pending");
    assert.equal(after[0].attempts, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
