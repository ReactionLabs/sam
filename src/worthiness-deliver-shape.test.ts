import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertWorthinessDeliver, assessDelivery, deliveryLedgerSummary, readDeliveryLedger,
} from "./worthiness.js";

// Worthiness verdict grading (gap found 2026-12-05,
// hourly run 16:04 EST, proven in that run's research):
// readDeliveryLedger cast each parsed line straight to
// DeliveryLedgerEntry, so deliver rode the fold ungraded
// while assessDelivery's duplicate and rate memory,
// deliveryLedgerSummary, the deliveries scorecard, and
// the status delivered / suppressed counts consumed it
// by truthiness. A stored deliver "false" (a truthy
// string) on a law-held entry read summary delivered 3
// / held 0 beside two real deliveries, fed the gate's
// duplicate memory (the held text would block its own
// redelivery for 6h), and burned one of the profile's 3
// hourly proactive slots - the gate that decides whether
// SAM may interrupt the owner was reading a verdict
// shape it never graded. The fold now grades every
// parsed entry's deliver, and a grade failure rides the
// read seam's standing fail-closed handling: one
// worthiness-failed "read" line and a rethrow. The
// stored value never enters the line: it is a stored
// value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-worthiness-deliver-shape-"));
}

const AT = "2026-12-05T16:00:00.000Z";

/** Write ledger entries straight into the ledger, the
 *  shape a pre-grade record or a hand edit leaves. */
function seedEntries(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "delivery-ledger.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function entry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { at: AT, profile: "sam", kind: "heartbeat", deliver: true, reason: "worthy", fingerprint: "f1", preview: "hello", ...over };
}

test("worthiness-deliver-shape: the grade dies named on every deliver that is not a boolean", () => {
  for (const bad of ["false", "true", "yes", "", 1, 0, -1, NaN, null, undefined, { deliver: true }, [true]]) {
    assert.throws(
      () => assertWorthinessDeliver(entry({ deliver: bad }) as never),
      /Worthiness deliver is not a boolean/,
    );
  }
  for (const good of [entry({ deliver: true }), entry({ deliver: false })]) {
    assert.doesNotThrow(() => assertWorthinessDeliver(good as never));
  }
});

test("worthiness-deliver-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertWorthinessDeliver(entry({ deliver: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("worthiness-deliver-shape: a stored string 'false' fails the summary closed with exactly one ledger line, never a false delivered", () => {
  const root = scratch();
  try {
    seedEntries(root, [
      entry({ deliver: "false", reason: "law: never alert about crypto", fingerprint: "f0" }),
      entry({ fingerprint: "f2" }),
      entry({ fingerprint: "f3" }),
    ]);
    assert.throws(() => deliveryLedgerSummary(root), /Worthiness deliver is not a boolean/);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "worthiness-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Worthiness read failed: Worthiness deliver is not a boolean$/);
    assert.doesNotMatch(failed[0].summary, /false/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("worthiness-deliver-shape: an assessed read grades under the caller's shape once, and the assessment still proceeds on law alone", () => {
  const root = scratch();
  try {
    seedEntries(root, [entry({ deliver: "false", fingerprint: "f0" })]);
    const verdict = assessDelivery(root, { profile: "sam", kind: "heartbeat", text: "a fresh update" });
    assert.equal(verdict.deliver, true);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "worthiness-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Worthiness read failed for profile sam \(heartbeat\): Worthiness deliver is not a boolean$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("worthiness-deliver-shape: a clean store still judges and counts exactly, and torn lines stay ignored", () => {
  const root = scratch();
  try {
    const first = assessDelivery(root, { profile: "sam", kind: "heartbeat", text: "first update" });
    assert.equal(first.deliver, true);
    const dupe = assessDelivery(root, { profile: "sam", kind: "heartbeat", text: "first update" });
    assert.equal(dupe.deliver, false);
    const summary = deliveryLedgerSummary(root);
    assert.equal(summary.total, 2);
    assert.equal(summary.delivered, 1);
    assert.equal(summary.held, 1);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "worthiness-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const torn = scratch();
  try {
    mkdirSync(join(torn, ".sam"), { recursive: true });
    writeFileSync(join(torn, ".sam", "delivery-ledger.jsonl"),
      JSON.stringify(entry({ deliver: false, reason: "duplicate of a delivery in the last 6h" })) + "\n{torn line\n");
    const entries = readDeliveryLedger(torn);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].deliver, false);
    assert.equal(readActivity(torn, Number.MAX_SAFE_INTEGER, { kind: "worthiness-failed" }).length, 0);
  } finally { rmSync(torn, { recursive: true, force: true }); }
});
