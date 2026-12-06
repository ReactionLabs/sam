import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { addChannel } from "./channels.js";
import { assertPairingGuard, pairingStatus, readPairingStore, redeemPairingCode } from "./pairing.js";

// Pairing guard grading (gap found 2026-12-05, hourly run
// 20:04 EST, proven in that run's research): rowToGuard
// REPAIRED the stored guard instead of grading it - a
// failures that was not an array folded to [], non-number
// entries dropped, a non-string lockedUntil folded to
// null - while the guard is the anti-brute-force record
// behind channel ownership. Beside clean guards, failures
// stored as "abc" read back as no failures at all, a
// mixed list kept -5 and 1.5 raw, and a guard holding 4
// recent failures with lockedUntil "not-a-date" was
// CLEARED by redeem itself (Date.parse NaN reads as no
// lock; the expired-lock branch resets failures), so the
// fifth failure restarted the count at 1 instead of
// locking the channel. The fold now grades the raw guard
// before repairing it, riding each seam's standing
// fail-closed handling: one pairing-failed line for the
// touch and a rethrow, and for redeem the throw lands
// before any mutation. The stored value never enters the
// error: guard counts are security data, not shape facts.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-pairing-guard-shape-"));
}
const T0 = Date.parse("2026-12-05T00:00:00.000Z");

/** Write a guard row straight into the store, the shape
 *  a pre-grade record or a hand edit leaves. */
function seedGuard(root: string, channelId: string, guard: Record<string, unknown>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "pairing.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS pairing_codes (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS pairing_guards (channelId TEXT PRIMARY KEY, data TEXT NOT NULL)");
    db.prepare("INSERT INTO pairing_guards (channelId, data) VALUES (?, ?)").run(channelId, JSON.stringify(guard));
  } finally { db.close(); }
}

function storedGuard(root: string, channelId: string): unknown {
  const db = openDatabase(join(root, ".sam", "pairing.db"));
  try {
    const row = db.prepare("SELECT data FROM pairing_guards WHERE channelId = ?").get(channelId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  } finally { db.close(); }
}

function failedLines(root: string) {
  return readActivity(root, 100, { kind: "pairing-failed" });
}

test("pairing-guard-shape: the grade dies named on every failures shape that is not an array of non-negative integers", () => {
  for (const bad of ["abc", 5, null, undefined, true, {}, [T0, "9999999999999"], [T0, -5], [T0, 1.5], [T0, NaN], [T0, Infinity], [T0, null]]) {
    assert.throws(
      () => assertPairingGuard({ failures: bad as never, lockedUntil: null }),
      /Pairing guard failures is not an array of non-negative integers/,
    );
  }
  for (const bad of ["not-a-date", "", 5, undefined, true, {}, []]) {
    assert.throws(
      () => assertPairingGuard({ failures: [], lockedUntil: bad as never }),
      /Pairing guard lockedUntil is not a valid timestamp or null/,
    );
  }
  // Failures grades first when both fields are misshapen.
  assert.throws(
    () => assertPairingGuard({ failures: "x" as never, lockedUntil: "y" as never }),
    /Pairing guard failures is not an array of non-negative integers/,
  );
  assert.doesNotThrow(() => assertPairingGuard({ failures: [], lockedUntil: null }));
  assert.doesNotThrow(() => assertPairingGuard({ failures: [0, T0 - 1000, T0], lockedUntil: new Date(T0 + 900_000).toISOString() }));
});

test("pairing-guard-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertPairingGuard({ failures: ["abc12345secret"] as never, lockedUntil: null }),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
  assert.throws(
    () => assertPairingGuard({ failures: [], lockedUntil: "abc12345secret" as never }),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("pairing-guard-shape: a poisoned failures field fails the store read named, with one pairing-failed read line", () => {
  const root = scratch();
  try {
    const c = addChannel(root, "telegram", "Guard Read", "trading", "SAM_CHANNEL_TG_GUARD_READ");
    seedGuard(root, c.id, { failures: "abc", lockedUntil: null });
    assert.throws(() => readPairingStore(root), /Pairing guard failures is not an array of non-negative integers/);
    const lines = failedLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0].summary, /^Pairing read failed: /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pairing-guard-shape: a poisoned lockedUntil dies named at the redeem seam and the guard row is left exactly as stored", () => {
  const root = scratch();
  try {
    const c = addChannel(root, "telegram", "Guard Redeem", "trading", "SAM_CHANNEL_TG_GUARD_REDEEM");
    const poisoned = { failures: [T0 - 1000, T0 - 2000, T0 - 3000, T0 - 4000], lockedUntil: "not-a-date" };
    seedGuard(root, c.id, poisoned);
    assert.throws(
      () => redeemPairingCode(root, c.id, "ZZZZ-ZZZZ", 999, T0 + 5000),
      /Pairing guard lockedUntil is not a valid timestamp or null/,
    );
    // Fail closed: the redeem attempt cleared nothing.
    assert.deepEqual(storedGuard(root, c.id), poisoned);
    const lines = failedLines(root);
    assert.equal(lines.length, 1);
    assert.match(lines[0].summary, /^Pairing redeem failed: /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pairing-guard-shape: a clean guard folds intact and the fifth failure still locks the channel", () => {
  const root = scratch();
  try {
    const c = addChannel(root, "telegram", "Guard Clean", "trading", "SAM_CHANNEL_TG_GUARD_CLEAN");
    seedGuard(root, c.id, { failures: [T0 - 1000, T0 - 2000, T0 - 3000, T0 - 4000], lockedUntil: null });
    assert.deepEqual(readPairingStore(root).guards[c.id], { failures: [T0 - 1000, T0 - 2000, T0 - 3000, T0 - 4000], lockedUntil: null });
    assert.equal(pairingStatus(root, T0)[0].recentFailures, 4);
    assert.deepEqual(redeemPairingCode(root, c.id, "ZZZZ-ZZZZ", 999, T0 + 5000), { ok: false, reason: "locked" });
    const after = readPairingStore(root).guards[c.id];
    assert.deepEqual(after.failures, []);
    assert.ok(after.lockedUntil && T0 + 5000 < Date.parse(after.lockedUntil));
    assert.equal(failedLines(root).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
