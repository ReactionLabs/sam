import test from "node:test";
import assert from "node:assert/strict";
import { parseStackHealth, countEnteredSetups } from "./stack-watch.js";

// Stack watch field grading (2026-12-04, hourly run 00:04 EST):
// parseStackHealth and countEnteredSetups are the deterministic
// stack watch's own readers - the watch built so no count is
// ever invented - yet they graded only some fields they key on.
// Scratch proof pre-build against the built dist: a null
// verdict row died on a raw TypeError, a paper_setups_count
// carried as the string "212" silently read null and -5
// recorded as -5, a fractional candidates_count 100.9 silently
// floored to 100, a total carried as the string "250" beside a
// 3-row page reported an EXACT 3 (the server's stated total
// silently discarded), a total of -1 fell through to the page,
// and a total of 7.9 floored to an "exact" 7. These tests pin
// the fix: every field the readers key on is graded under the
// standing named errors (fact failures, never the "Stack tool
// returned" parse-wobble class). Absent or null
// paper_setups_count still reads null and an absent or null
// total still falls to the page logic.

function mcpText(value: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

const HEALTH = {
  tables: {
    candidates_count: 282966,
    candidates_newest: "2026-11-04T22:45:59.894Z",
    paper_setups_count: 212,
  },
  candidate_verdicts: [
    { verdict: "PENDING", n: 281818 },
    { verdict: "ALERT", n: 9 },
  ],
};

function healthWith(tables: Record<string, unknown>, verdicts?: unknown) {
  return mcpText({
    tables: { ...HEALTH.tables, ...tables },
    candidate_verdicts: verdicts ?? HEALTH.candidate_verdicts,
  });
}

test("the full good health read resolves exactly", () => {
  const facts = parseStackHealth(mcpText(HEALTH));
  assert.equal(facts.candidatesTotal, 282966);
  assert.equal(facts.candidatesNewest, "2026-11-04T22:45:59.894Z");
  assert.equal(facts.paperSetupsTotal, 212);
  assert.deepEqual(facts.verdicts, [
    { verdict: "PENDING", n: 281818 },
    { verdict: "ALERT", n: 9 },
  ]);
});

test("a null verdict row dies named, never raw", () => {
  assert.throws(
    () => parseStackHealth(healthWith({}, [null])),
    /stack_health returned a verdict row that is not an object/);
});

test("an array verdict row dies named", () => {
  assert.throws(
    () => parseStackHealth(healthWith({}, [["ALERT", 9]])),
    /stack_health returned a verdict row that is not an object/);
});

test("a string paper_setups_count dies named instead of reading as absent", () => {
  assert.throws(
    () => parseStackHealth(healthWith({ paper_setups_count: "212" })),
    /stack_health is missing a usable paper_setups_count/);
});

test("a negative paper_setups_count dies named instead of recording as a count", () => {
  assert.throws(
    () => parseStackHealth(healthWith({ paper_setups_count: -5 })),
    /stack_health is missing a usable paper_setups_count/);
});

test("an absent or null paper_setups_count still reads null", () => {
  const absent = mcpText({
    tables: { candidates_count: 5, candidates_newest: "x" },
    candidate_verdicts: [{ verdict: "A", n: 1 }],
  });
  assert.equal(parseStackHealth(absent).paperSetupsTotal, null);
  assert.equal(parseStackHealth(healthWith({ paper_setups_count: null })).paperSetupsTotal, null);
});

test("a fractional candidates_count dies named instead of flooring", () => {
  assert.throws(
    () => parseStackHealth(healthWith({ candidates_count: 100.9 })),
    /stack_health is missing a usable candidates_count/);
});

test("a fractional verdict count dies named instead of flooring", () => {
  assert.throws(
    () => parseStackHealth(healthWith({}, [{ verdict: "ALERT", n: 9.5 }])),
    /stack_health is missing a usable verdict count/);
});

test("a good total is cited exactly", () => {
  assert.deepEqual(countEnteredSetups(mcpText({ total: 250, paper_setups: [] })), { count: 250, exact: true });
});

test("a string total dies named instead of falling back to the page", () => {
  assert.throws(
    () => countEnteredSetups(mcpText({ total: "250", paper_setups: [{}, {}, {}] })),
    /paper_setups returned an unusable total/);
});

test("a negative total dies named instead of falling back to the page", () => {
  assert.throws(
    () => countEnteredSetups(mcpText({ total: -1, paper_setups: [] })),
    /paper_setups returned an unusable total/);
});

test("a fractional total dies named instead of flooring to an exact count", () => {
  assert.throws(
    () => countEnteredSetups(mcpText({ total: 7.9, paper_setups: [] })),
    /paper_setups returned an unusable total/);
});

test("an absent or null total still falls to the page logic", () => {
  assert.deepEqual(countEnteredSetups(mcpText({ paper_setups: [{}, {}, {}] })), { count: 3, exact: true });
  assert.deepEqual(countEnteredSetups(mcpText({ total: null, paper_setups: [{}, {}, {}] })), { count: 3, exact: true });
});

test("a full page with no total still reads as a floor", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
  assert.deepEqual(countEnteredSetups(mcpText({ paper_setups: rows })), { count: 100, exact: false });
});
