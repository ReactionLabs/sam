import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { answerJudgeSummary, assertAnswerJudgeMalformed } from "./answer-judge.js";

// Answer judge malformed grading (gap found 2026-12-05,
// hourly run 17:04 EST, proven in that run's research):
// parseRecord special-cased only malformed === true, so
// any other non-boolean malformed rode the fold ungraded
// while the summary and every sibling fold consume the
// flag by truthiness (!r.malformed) to decide scored vs
// malformed. Beside one clean scored record and one real
// malformed record, a scored record stored with malformed
// "false" read summary judged 1 / malformed 2 instead of
// judged 2 / malformed 1. The fold now grades every
// admitted record's malformed and a grade failure rides
// the read seam's standing fail-closed handling: one
// answer-judge-failed "read" line and a rethrow - the
// surfaces surface the error instead of a false split.
// The stored value never enters the line: it is a stored
// value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-answer-judge-malformed-shape-"));
}

const AT = "2026-12-05T17:00:00.000Z";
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

function malformedRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return record({ malformed: true, scores: null, notes: null, overall: null, verdict: null, ...over });
}

test("answer-judge-malformed-shape: the grade dies named on every malformed that is not a boolean", () => {
  for (const bad of ["false", "true", "abc", 0, 1, -1, NaN, null, undefined, { flag: false }, [false]]) {
    assert.throws(
      () => assertAnswerJudgeMalformed(record({ malformed: bad }) as never),
      /Answer judge malformed is not a boolean/,
    );
  }
  for (const good of [true, false]) {
    assert.doesNotThrow(() => assertAnswerJudgeMalformed(record({ malformed: good }) as never));
  }
});

test("answer-judge-malformed-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertAnswerJudgeMalformed(record({ malformed: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("answer-judge-malformed-shape: a poisoned flag fails the summary closed with exactly one ledger line, never a false split", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ malformed: "false" }), malformedRecord()]);
    assert.throws(() => answerJudgeSummary(root), /Answer judge malformed is not a boolean/);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "answer-judge-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Answer judge read failed: Answer judge malformed is not a boolean$/);
    assert.doesNotMatch(failed[0].summary, /false/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("answer-judge-malformed-shape: a truthy numeric flag dies named instead of reclassifying its record, and a clean store still reads its exact split", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ malformed: 1 })]);
    assert.throws(() => answerJudgeSummary(root), /Answer judge malformed is not a boolean/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRecords(clean, [record(), record({ overall: 2.5, verdict: "weak" }), malformedRecord()]);
    const summary = answerJudgeSummary(clean);
    assert.equal(summary.judged, 2);
    assert.equal(summary.malformed, 1);
    assert.equal(summary.meanOverall, 3.75);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "answer-judge-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("answer-judge-malformed-shape: misshapen scores, a non-number overall, and torn lines keep their standing contracts and are never graded", () => {
  const root = scratch();
  try {
    // A record whose SCORES are misshapen or whose
    // overall is not a number at all was never admitted
    // by the fold and still is not - that filter is the
    // standing contract, unchanged by this grade; its
    // flag is never reached, however poisoned. A real
    // malformed record (boolean true) keeps its null
    // overall and passes the grade. Torn lines stay
    // ignored.
    mkdirSync(join(root, ".sam"), { recursive: true });
    writeFileSync(join(root, ".sam", "answer-judge.jsonl"),
      JSON.stringify(record({ scores: { ...SCORES, answered: 9 }, malformed: "false" })) + "\n" +
      JSON.stringify(record({ overall: "999", malformed: "false" })) + "\n" +
      JSON.stringify(malformedRecord({ overall: 999 })) + "\n" +
      "{torn line\n");
    const summary = answerJudgeSummary(root);
    assert.equal(summary.judged, 0);
    assert.equal(summary.malformed, 1);
    assert.equal(summary.meanOverall, null);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "answer-judge-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
