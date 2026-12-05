import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertGoldfishChangeCount, goldfishStatus } from "./goldfish.js";
import { recordChange } from "./verification.js";

// Goldfish changeCount grading (gap found 2026-12-05,
// hourly run 11:04 EST, proven in that run's research):
// readRecords cast each stored line straight to
// GoldfishRecord and admitted it only on verdict PASS /
// BLOCK and an Array changeHashes, so changeCount rode
// the fold ungraded while goldfishStatus rode it through
// the coverage arithmetic raw. Over 3 recorded changes a
// PASS record covers exactly, a stored "abc" read
// uncoveredChanges as NaN, -5 read an impossible 8
// uncovered over a total of 3, "3" read exact coverage
// as stale on type alone, and 2.5 read uncovered 0.5.
// The fold now grades every admitted record's
// changeCount and a grade failure rides the read seam's
// standing fail-closed handling: one goldfish-failed
// "read" line for "ledger" and a rethrow - the status
// and gate surfaces surface the error instead of a
// false coverage state. The stored value never enters
// the line: it is a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-goldfish-count-shape-"));
}

const AT = "2026-12-05T11:00:00.000Z";

/** Write goldfish records straight into the ledger, the
 *  shape a pre-grade record or a hand edit leaves. */
function seedRecords(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "goldfish.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function seedChanges(root: string, n: number): string[] {
  const hashes: string[] = [];
  for (let i = 1; i <= n; i++) {
    const hash = "hash" + i;
    hashes.push(hash);
    recordChange(root, { path: "f" + i + ".ts", replacementHash: hash, source: "code-write" });
  }
  return hashes;
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: AT, spec: "spec", model: "model", changeCount: 3,
    changeHashes: ["hash1", "hash2", "hash3"], verdict: "PASS",
    summary: "ok", findings: [], malformed: false, ...over,
  };
}

test("goldfish-change-count-shape: the grade dies named on every count that is not a non-negative integer", () => {
  for (const bad of ["abc", "3", "", -1, -5, 2.5, NaN, null, undefined, true, false, { count: 3 }, [3]]) {
    assert.throws(
      () => assertGoldfishChangeCount(record({ changeCount: bad }) as never),
      /Goldfish changeCount is not a non-negative integer/,
    );
  }
  for (const good of [0, 3, 999999999]) {
    assert.doesNotThrow(() => assertGoldfishChangeCount(record({ changeCount: good }) as never));
  }
});

test("goldfish-change-count-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertGoldfishChangeCount(record({ changeCount: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("goldfish-change-count-shape: a poisoned count fails the status closed with exactly one ledger line, never a false coverage state", () => {
  const root = scratch();
  try {
    seedChanges(root, 3);
    seedRecords(root, [record({ changeCount: "abc" })]);
    assert.throws(() => goldfishStatus(root), /Goldfish changeCount is not a non-negative integer/);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "goldfish-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Goldfish read failed for ledger: Goldfish changeCount is not a non-negative integer$/);
    assert.doesNotMatch(failed[0].summary, /abc/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("goldfish-change-count-shape: a stored negative dies named instead of inventing uncovered changes, and a clean store still reads pass exactly", () => {
  const root = scratch();
  try {
    seedChanges(root, 3);
    seedRecords(root, [record({ changeCount: -5 })]);
    assert.throws(() => goldfishStatus(root), /Goldfish changeCount is not a non-negative integer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    const hashes = seedChanges(clean, 3);
    seedRecords(clean, [record({ changeHashes: hashes })]);
    const status = goldfishStatus(clean);
    assert.equal(status.state, "pass");
    assert.equal(status.totalChanges, 3);
    assert.equal(status.uncoveredChanges, 0);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "goldfish-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("goldfish-change-count-shape: misshapen verdict or hashes keep their standing not-admitted contract, and torn lines stay ignored", () => {
  const root = scratch();
  try {
    seedChanges(root, 3);
    // A record whose VERDICT or HASHES are misshapen was
    // never admitted by the fold and still is not - that
    // filter is the standing contract, unchanged by this
    // grade; its changeCount is never reached.
    writeFileSync(join(root, ".sam", "goldfish.jsonl"),
      JSON.stringify(record({ verdict: "MAYBE", changeCount: "abc" })) + "\n" +
      JSON.stringify(record({ changeHashes: "hash1", changeCount: "abc" })) + "\n" +
      "{torn line\n");
    const status = goldfishStatus(root);
    assert.equal(status.state, "stale");
    assert.equal(status.latest, null);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "goldfish-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
