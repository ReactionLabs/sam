import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertContextMeterTierCounts, contextSummary, contextToday, readContextMeters, recordContextMeter,
} from "./context-meter.js";

// Context meter tier count grading (gap found 2026-12-05,
// hourly run 10:04 EST, proven in that run's research):
// readContextMeters cast each stored line straight to
// ContextMeterEntry and filtered only on
// validCount(totalChars) && validCount(totalWords), so the
// six tier fields rode the fold ungraded while summarize
// summed all six raw. A ledger of four rows (900/100 tiers,
// totalChars 1400, totalWords 200) with systemChars "abc",
// lawChars -500000, and historyChars "5000" read
// systemChars as the STRING "900abc900900", lawChars as
// -499700, and historyChars as "3005000" with totalChars a
// clean 5600 - the graded fields stayed true while their
// sibling summands printed garbage as truth. The fold now
// grades every admitted entry's six tier counts and a
// grade failure rides the read seam's standing fail-closed
// handling: one context-failed "read" line and a rethrow -
// the summaries surface the error instead of a false
// bucket. The stored value never enters the line: it is a
// stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-context-counts-shape-"));
}

const AT = "2026-12-05T10:00:00.000Z";

const TIERS = ["systemChars", "lawChars", "recallChars", "standingChars", "summaryChars", "historyChars"] as const;

/** Write context rows straight into the ledger, the shape
 *  a pre-grade record or a hand edit of the file leaves. */
function seedContext(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "context.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: AT, actor: "dip", route: "chat",
    systemChars: 900, lawChars: 100, recallChars: 100, standingChars: 100,
    summaryChars: 100, historyChars: 100, totalChars: 1400, totalWords: 200, ...over,
  };
}

test("context-meter-tier-counts-shape: the grade dies named on every tier count that is not a non-negative integer", () => {
  for (const field of TIERS) {
    for (const bad of ["abc", "5000", "", -1, -500000, 2.5, NaN, null, undefined, true, false, { count: 5 }, [5]]) {
      assert.throws(
        () => assertContextMeterTierCounts(row({ [field]: bad }) as never),
        new RegExp("Context meter " + field + " is not a non-negative integer"),
      );
    }
  }
  for (const good of [0, 7, 999999999]) {
    const full: Record<string, unknown> = {};
    for (const field of TIERS) full[field] = good;
    assert.doesNotThrow(() => assertContextMeterTierCounts(row(full) as never));
  }
});

test("context-meter-tier-counts-shape: the grade's error never carries the stored value, and tiers grade in record order", () => {
  assert.throws(
    () => assertContextMeterTierCounts(row({ systemChars: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
  assert.throws(
    () => assertContextMeterTierCounts(row({ systemChars: "x", historyChars: "y" }) as never),
    /Context meter systemChars is not a non-negative integer/,
    "one entry, one complaint: the first bad field names the failure",
  );
});

test("context-meter-tier-counts-shape: a poisoned summand fails the summary closed with exactly one ledger line, never a false bucket", () => {
  const root = scratch();
  try {
    seedContext(root, [row({}), row({ systemChars: "abc" })]);
    assert.throws(() => contextSummary(root), /Context meter systemChars is not a non-negative integer/);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "context-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Context meter read failed: Context meter systemChars is not a non-negative integer$/);
    assert.doesNotMatch(failed[0].summary, /abc/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("context-meter-tier-counts-shape: a stored negative dies named instead of erasing real context, and a clean store still sums exactly", () => {
  const root = scratch();
  try {
    seedContext(root, [row({}), row({ lawChars: -500000 })]);
    assert.throws(() => contextSummary(root), /Context meter lawChars is not a non-negative integer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    recordContextMeter(clean, {
      actor: "dip", route: "chat", systemChars: 900, lawChars: 100, recallChars: 100,
      standingChars: 100, summaryChars: 100, historyChars: 100, totalChars: 1400, totalWords: 200,
    });
    recordContextMeter(clean, {
      actor: "dip", route: "chat", systemChars: 200, lawChars: 50, recallChars: 50,
      standingChars: 50, summaryChars: 50, historyChars: 50, totalChars: 450, totalWords: 60,
    });
    const all = contextSummary(clean);
    assert.equal(all.turns, 2);
    assert.equal(all.systemChars, 1100);
    assert.equal(all.lawChars, 150);
    assert.equal(all.historyChars, 150);
    assert.equal(all.totalChars, 1850);
    assert.equal(all.totalWords, 260);
    assert.equal(readContextMeters(clean).length, 2);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "context-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("context-meter-tier-counts-shape: the today surface fails named too, and misshapen totals keep their standing not-admitted contract", () => {
  const root = scratch();
  try {
    seedContext(root, [row({ historyChars: "5000" })]);
    assert.throws(() => contextToday(root, new Date(AT)), /Context meter historyChars is not a non-negative integer/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "context-failed" }).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const totals = scratch();
  try {
    // A row whose TOTALS are misshapen was never admitted
    // by the fold and still is not - that filter is the
    // standing contract, unchanged by this grade; its
    // tier counts are never reached.
    seedContext(totals, [row({ totalChars: "abc", systemChars: "abc" }), row({ totalWords: "abc", lawChars: "abc" }), row({})]);
    const entries = readContextMeters(totals);
    assert.equal(entries.length, 1);
    assert.equal(contextSummary(totals).totalChars, 1400);
    assert.equal(readActivity(totals, Number.MAX_SAFE_INTEGER, { kind: "context-failed" }).length, 0);
  } finally { rmSync(totals, { recursive: true, force: true }); }
});
