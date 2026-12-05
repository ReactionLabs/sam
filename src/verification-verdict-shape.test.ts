import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertVerificationVerdict, listChanges, recordChange, recordVerification,
  verificationStatus,
} from "./verification.js";

// Verification verdict grading (gap found 2026-12-05,
// hourly run 15:04 EST, proven in that run's research):
// readEvents admitted a verification event on its type
// and stamp alone, so kind and passed rode the fold
// ungraded while verificationStatus consumed them by
// truthiness and by an else branch. A stored passed
// "false" (a truthy string) beside a passing test read
// state "verified" with buildPassed true, a stored kind
// "tes" counted as the test pass, and a stored passed 0
// read as a failure by falsiness alone - the gate that
// decides whether work may close as done was reading
// shapes it never graded. The fold now grades every
// admitted verification event's kind and passed, and a
// grade failure rides the read seam's standing
// fail-closed handling: one verification-failed "read"
// line for "ledger" and a rethrow - the status surfaces
// surface the error instead of a false verified. The
// stored value never enters the line: it is a stored
// value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-verification-verdict-shape-"));
}

const AT = "2026-12-05T15:00:00.000Z";

/** Write ledger events straight into the ledger, the
 *  shape a pre-grade record or a hand edit leaves. */
function seedEvents(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "verifications.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function change(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "change", at: AT, path: "src/x.ts", replacementHash: "h1", source: "test", ...over };
}

function verdict(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "verification", at: AT, kind: "build", passed: true, runId: "r1", ...over };
}

test("verification-verdict-shape: the grade dies named on every kind that is not build or test and every passed that is not a boolean", () => {
  for (const bad of ["tes", "builds", "", "BUILD", 1, 0, null, undefined, true, false, { kind: "build" }, ["build"]]) {
    assert.throws(
      () => assertVerificationVerdict(verdict({ kind: bad }) as never),
      /Verification kind is not a known verification kind/,
    );
  }
  for (const bad of ["false", "true", "yes", "", 1, 0, -1, NaN, null, undefined, { passed: true }, [true]]) {
    assert.throws(
      () => assertVerificationVerdict(verdict({ passed: bad }) as never),
      /Verification passed is not a boolean/,
    );
  }
  for (const good of [
    verdict({ kind: "build", passed: true }),
    verdict({ kind: "test", passed: false }),
    change(),
  ]) {
    assert.doesNotThrow(() => assertVerificationVerdict(good as never));
  }
});

test("verification-verdict-shape: the grade's error never carries the stored value, and kind grades before passed", () => {
  assert.throws(
    () => assertVerificationVerdict(verdict({ passed: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
  assert.throws(
    () => assertVerificationVerdict(verdict({ kind: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
  assert.throws(
    () => assertVerificationVerdict(verdict({ kind: "tes", passed: "false" }) as never),
    /Verification kind is not a known verification kind/,
    "one event, one complaint: the first bad field names the failure",
  );
});

test("verification-verdict-shape: a stored string 'false' fails the status closed with exactly one ledger line, never a false verified", () => {
  const root = scratch();
  try {
    seedEvents(root, [
      change(),
      verdict({ kind: "build", passed: "false" }),
      verdict({ kind: "test", passed: true, runId: "r2" }),
    ]);
    assert.throws(() => verificationStatus(root), /Verification passed is not a boolean/);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "verification-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Verification read failed for ledger: Verification passed is not a boolean$/);
    assert.doesNotMatch(failed[0].summary, /false/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("verification-verdict-shape: a stored kind typo dies named instead of counting as the test pass, and a clean store still verifies exactly", () => {
  const root = scratch();
  try {
    seedEvents(root, [
      change(),
      verdict({ kind: "build", passed: true }),
      verdict({ kind: "tes", passed: true, runId: "r2" }),
    ]);
    assert.throws(() => verificationStatus(root), /Verification kind is not a known verification kind/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "verification-failed" }).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    recordChange(clean, { path: "src/x.ts", replacementHash: "h1", source: "test" });
    recordVerification(clean, { kind: "build", passed: true, runId: "r1" });
    recordVerification(clean, { kind: "test", passed: false, runId: "r2" });
    const failedState = verificationStatus(clean);
    assert.equal(failedState.state, "failed");
    assert.equal(failedState.buildPassedAfterChange, true);
    assert.equal(failedState.testPassedAfterChange, false);
    recordVerification(clean, { kind: "test", passed: true, runId: "r3" });
    const verified = verificationStatus(clean);
    assert.equal(verified.state, "verified");
    assert.equal(verified.pendingChanges.length, 0);
    assert.equal(listChanges(clean).length, 1);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "verification-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("verification-verdict-shape: misshapen types and stamps keep their standing not-admitted contract, change events are never graded, and torn lines stay ignored", () => {
  const root = scratch();
  try {
    // A record whose type is not change/verification or
    // whose stamp is not a string was never admitted by
    // the fold and still is not - that filter is the
    // standing contract, unchanged by this grade; its
    // verdict fields are never reached. A change event
    // carries no verdict and is never graded, however
    // poisoned its extra stored fields.
    mkdirSync(join(root, ".sam"), { recursive: true });
    writeFileSync(join(root, ".sam", "verifications.jsonl"),
      JSON.stringify(verdict({ type: "other", kind: "tes", passed: "false" })) + "\n" +
      JSON.stringify(verdict({ at: 42, kind: "tes", passed: "false" })) + "\n" +
      JSON.stringify(change({ kind: "tes", passed: "false" })) + "\n" +
      "{torn line\n");
    const status = verificationStatus(root);
    assert.equal(status.state, "unverified");
    assert.equal(status.pendingChanges.length, 1);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "verification-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
