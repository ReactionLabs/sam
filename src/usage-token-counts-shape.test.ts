import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertUsageTokenCounts, readUsage, recordUsage, usageSummary, usageToday,
} from "./usage.js";

// Usage prompt/completion token grading (gap found
// 2026-12-05, hourly run 09:04 EST, proven in that run's
// research): readUsage cast each stored line straight to
// UsageEntry and filtered only on validCount(totalTokens),
// so a stored promptTokens / completionTokens rode the
// fold ungraded while summarize's add() summed all three
// raw into every bucket. A ledger of four 900/100/1000
// rows with promptTokens "abc", promptTokens -500000, and
// completionTokens "5000" read promptTokens as the STRING
// "900abc-500000900" and completionTokens as "3005000"
// with totalTokens a clean 4000 - the graded field stayed
// true while its sibling summands printed garbage as
// truth. The fold now grades every admitted entry's two
// counts and a grade failure rides the read seam's
// standing fail-closed handling: one usage-failed
// "ledger read" line and a rethrow - the summaries
// surface the error instead of a false bucket. The stored
// value never enters the line: it is a stored value, not
// a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-usage-counts-shape-"));
}

const AT = "2026-12-05T10:00:00.000Z";

/** Write usage rows straight into the ledger, the shape a
 *  pre-grade record or a hand edit of the file leaves. */
function seedUsage(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "usage.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: AT, actor: "dip", route: "chat", tier: "main", model: "m1",
    promptTokens: 900, completionTokens: 100, totalTokens: 1000, ...over,
  };
}

test("usage-token-counts-shape: the grade dies named on every prompt/completion count that is not a non-negative integer", () => {
  for (const bad of ["abc", "5000", "", -1, -500000, 2.5, NaN, null, undefined, true, false, { count: 5 }, [5]]) {
    assert.throws(() => assertUsageTokenCounts(row({ promptTokens: bad }) as never), /Usage promptTokens is not a non-negative integer/);
    assert.throws(() => assertUsageTokenCounts(row({ completionTokens: bad }) as never), /Usage completionTokens is not a non-negative integer/);
  }
  for (const good of [0, 7, 999999999]) {
    assert.doesNotThrow(() => assertUsageTokenCounts(row({ promptTokens: good, completionTokens: good }) as never));
  }
});

test("usage-token-counts-shape: the grade's error never carries the stored value, and prompt grades before completion", () => {
  assert.throws(
    () => assertUsageTokenCounts(row({ promptTokens: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
  assert.throws(
    () => assertUsageTokenCounts(row({ promptTokens: "x", completionTokens: "y" }) as never),
    /Usage promptTokens is not a non-negative integer/,
    "one entry, one complaint: the first bad field names the failure",
  );
});

test("usage-token-counts-shape: a poisoned summand fails the summary closed with exactly one ledger line, never a false bucket", () => {
  const root = scratch();
  try {
    seedUsage(root, [row({}), row({ promptTokens: "abc" })]);
    assert.throws(() => usageSummary(root), /Usage promptTokens is not a non-negative integer/);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "usage-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Usage ledger read failed: Usage promptTokens is not a non-negative integer$/);
    assert.doesNotMatch(failed[0].summary, /abc/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage-token-counts-shape: a stored negative dies named instead of erasing real spend, and a clean store still sums exactly", () => {
  const root = scratch();
  try {
    seedUsage(root, [row({}), row({ promptTokens: -500000 })]);
    assert.throws(() => usageSummary(root), /Usage promptTokens is not a non-negative integer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    recordUsage(clean, { actor: "dip", route: "chat", tier: "main", model: "m1", promptTokens: 900, completionTokens: 100 });
    recordUsage(clean, { actor: "dip", route: "chat", tier: "main", model: "m1", promptTokens: 200, completionTokens: 50, totalTokens: 250 });
    const all = usageSummary(clean);
    assert.equal(all.promptTokens, 1100);
    assert.equal(all.completionTokens, 150);
    assert.equal(all.totalTokens, 1250);
    assert.equal(all.byModel["m1"].promptTokens, 1100);
    assert.equal(readUsage(clean).length, 2);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "usage-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("usage-token-counts-shape: the today surface fails named too, and a misshapen total keeps its standing not-admitted contract", () => {
  const root = scratch();
  try {
    seedUsage(root, [row({ completionTokens: "5000" })]);
    assert.throws(() => usageToday(root, new Date(AT)), /Usage completionTokens is not a non-negative integer/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "usage-failed" }).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const totals = scratch();
  try {
    // A row whose TOTAL is misshapen was never admitted by
    // the fold and still is not - that filter is the
    // standing contract, unchanged by this grade; its
    // prompt/completion counts are never reached.
    seedUsage(totals, [row({ totalTokens: "abc", promptTokens: "abc" }), row({})]);
    const entries = readUsage(totals);
    assert.equal(entries.length, 1);
    assert.equal(usageSummary(totals).totalTokens, 1000);
    assert.equal(readActivity(totals, Number.MAX_SAFE_INTEGER, { kind: "usage-failed" }).length, 0);
  } finally { rmSync(totals, { recursive: true, force: true }); }
});
