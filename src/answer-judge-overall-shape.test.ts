import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { answerJudgeSummary, assertAnswerJudgeOverall } from "./answer-judge.js";

// Answer judge overall grading (gap found 2026-12-05,
// hourly run 12:04 EST, proven in that run's research):
// parseRecord admitted a scored record on its strings
// and its per-dimension scores (a number, 0 to 5, or
// not admitted), but the overall field rode the fold
// on typeof number alone while answerJudgeSummary sums
// it raw into meanOverall. Beside records whose four
// dimension scores are all a clean 5, a stored overall
// 999 read meanOverall 502 and a stored -500 read
// -247.5, with byDimension a clean 5 throughout. The
// fold now grades every admitted scored record's
// overall and a grade failure rides the read seam's
// standing fail-closed handling: one answer-judge-failed
// "read" line and a rethrow - the summary and status
// surfaces surface the error instead of a false mean.
// The stored value never enters the line: it is a
// stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-answer-judge-overall-shape-"));
}

const AT = "2026-12-05T12:00:00.000Z";
const SCORES = { answered: 5, grounded: 5, noInventedFacts: 5, rightLength: 5 };
const NOTES = { answered: "a", grounded: "b", noInventedFacts: "c", rightLength: "d" };

/** Write judge records straight into the ledger, the
 *  shape a pre-grade record or a hand edit leaves. */
function seedRecords(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "answer-judge.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: AT, chatId: null, userMessageId: null, assistantMessageId: null,
    actor: "sam", model: "model", scores: SCORES, notes: NOTES,
    overall: 5, verdict: "strong", summary: "ok", malformed: false, ...over,
  };
}

test("answer-judge-overall-shape: the grade dies named on every overall that is not a finite score between 0 and 5", () => {
  for (const bad of [999, -500, -0.01, 5.01, NaN, Infinity, -Infinity, "5", "abc", null, undefined, true, false, { score: 5 }, [5]]) {
    assert.throws(
      () => assertAnswerJudgeOverall(record({ overall: bad }) as never),
      /Answer judge overall is not a score between 0 and 5/,
    );
  }
  for (const good of [0, 2.5, 4.75, 5]) {
    assert.doesNotThrow(() => assertAnswerJudgeOverall(record({ overall: good }) as never));
  }
});

test("answer-judge-overall-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertAnswerJudgeOverall(record({ overall: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("answer-judge-overall-shape: a poisoned overall fails the summary closed with exactly one ledger line, never a false mean", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ overall: 999 })]);
    assert.throws(() => answerJudgeSummary(root), /Answer judge overall is not a score between 0 and 5/);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "answer-judge-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Answer judge read failed: Answer judge overall is not a score between 0 and 5$/);
    assert.doesNotMatch(failed[0].summary, /999/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("answer-judge-overall-shape: a stored negative dies named instead of dragging the mean below zero, and a clean store still reads its exact mean", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ overall: -500 })]);
    assert.throws(() => answerJudgeSummary(root), /Answer judge overall is not a score between 0 and 5/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRecords(clean, [record(), record({ overall: 2.5, verdict: "weak" })]);
    const summary = answerJudgeSummary(clean);
    assert.equal(summary.judged, 2);
    assert.equal(summary.meanOverall, 3.75);
    assert.equal(summary.byDimension.answered, 5);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "answer-judge-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("answer-judge-overall-shape: misshapen scores, a non-number overall, and malformed records keep their standing contracts, and torn lines stay ignored", () => {
  const root = scratch();
  try {
    // A record whose SCORES are misshapen or whose
    // overall is not a number at all was never admitted
    // by the fold and still is not - that filter is the
    // standing contract, unchanged by this grade; its
    // overall is never reached. A malformed record
    // keeps its null overall by construction and is
    // never graded, however poisoned its stored overall.
    mkdirSync(join(root, ".sam"), { recursive: true });
    writeFileSync(join(root, ".sam", "answer-judge.jsonl"),
      JSON.stringify(record({ scores: { ...SCORES, answered: 9 }, overall: 999 })) + "\n" +
      JSON.stringify(record({ overall: "999" })) + "\n" +
      JSON.stringify(record({ malformed: true, scores: null, notes: null, overall: 999, verdict: null })) + "\n" +
      "{torn line\n");
    const summary = answerJudgeSummary(root);
    assert.equal(summary.judged, 0);
    assert.equal(summary.malformed, 1);
    assert.equal(summary.meanOverall, null);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "answer-judge-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
