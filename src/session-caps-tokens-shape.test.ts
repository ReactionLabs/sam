import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import {
  assertSessionCapsTurnTokens, noteCapTrip, recordSessionTurn, sessionCapStatus, sessionUsageToday,
} from "./session-caps.js";

// Session caps turn tokens grading (gap found 2026-12-05,
// hourly run 08:04 EST, proven in that run's research):
// readEvents cast each stored line straight to CapsEvent
// and filtered only on type / at / chatId, so a turn
// event's tokens rode the fold ungraded while both
// consumers summed it raw. A stored "abc" beside 900,000
// real tokens of a 1,000,000 cap read tokensUsed as the
// string "900000abc" with capped false, a stored
// -500,000 read 900,000 of real spend as 400,000, a
// stored "5000" read "05000", and sessionUsageToday
// printed the garbage as truth - the spend bound failed
// open through arithmetic, with no ledger line anywhere.
// The fold now grades every admitted turn event's tokens
// and a grade failure rides the read seam's standing
// fail-closed handling: one session-caps-failed line,
// the error tagged, a rethrow - the gate fails the turn
// closed and the status surface surfaces the error
// instead of a false number. The stored value never
// enters the line: it is a stored value, not a shape
// fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-caps-tokens-shape-"));
}

const NOW = new Date("2026-11-09T15:00:00.000Z");
const TODAY = "2026-11-09T10:00:00.000Z";

/** Write caps events straight into the ledger, the shape a
 *  pre-grade record or a hand edit of the file leaves. */
function seedCaps(root: string, events: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "session-caps.jsonl"),
    events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function turn(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "turn", at: TODAY, chatId: "c1", route: "chat", tokens: 10, ...over };
}

test("session-caps-tokens-shape: the grade dies named on every tokens that is not a non-negative integer", () => {
  for (const bad of ["abc", "5000", "", -1, -500000, 2.5, NaN, null, undefined, true, false, { count: 5 }, [5]]) {
    assert.throws(() => assertSessionCapsTurnTokens(turn({ tokens: bad }) as never), /Session caps turn tokens is not a non-negative integer/);
  }
  for (const good of [0, 7, 999999999]) {
    assert.doesNotThrow(() => assertSessionCapsTurnTokens(turn({ tokens: good }) as never));
  }
});

test("session-caps-tokens-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertSessionCapsTurnTokens(turn({ tokens: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("session-caps-tokens-shape: a poisoned summand fails the gate closed with exactly one ledger line, never a false status", () => {
  const root = scratch();
  try {
    seedCaps(root, [turn({ tokens: 900000 }), turn({ tokens: "abc", at: "2026-11-09T11:00:00.000Z" })]);
    assert.throws(
      () => sessionCapStatus(root, "c1", NOW, { SAM_SESSION_MAX_TOKENS: "1000000" }),
      /Session caps turn tokens is not a non-negative integer/,
    );
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "session-caps-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Session caps ledger read failed for chat c1: /);
    assert.doesNotMatch(failed[0].summary, /abc/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("session-caps-tokens-shape: a stored negative dies named instead of erasing real spend, and a clean store still caps exactly", () => {
  const root = scratch();
  try {
    seedCaps(root, [turn({ tokens: 900000 }), turn({ tokens: -500000, at: "2026-11-09T11:00:00.000Z" })]);
    assert.throws(
      () => sessionCapStatus(root, "c1", NOW, { SAM_SESSION_MAX_TOKENS: "1000000" }),
      /Session caps turn tokens is not a non-negative integer/,
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    recordSessionTurn(clean, { chatId: "c1", route: "chat", tokens: 900000, at: TODAY });
    recordSessionTurn(clean, { chatId: "c1", route: "chat", tokens: 200000, at: TODAY });
    const status = sessionCapStatus(clean, "c1", NOW, { SAM_SESSION_MAX_TOKENS: "1000000" });
    assert.equal(status.tokensUsed, 1100000);
    assert.equal(status.capped, true);
    assert.equal(status.reason, "tokens");
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "session-caps-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("session-caps-tokens-shape: the usage surface fails named too, and a cap trip on a poisoned store is not double-counted", () => {
  const root = scratch();
  try {
    seedCaps(root, [turn({ tokens: "5000" })]);
    assert.throws(() => sessionUsageToday(root, NOW, {}), /Session caps turn tokens is not a non-negative integer/);
    assert.equal(noteCapTrip(root, "c1", "chat", "tokens", NOW), false);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "session-caps-failed" });
    // One line per failed read (the usage read above and
    // noteCapTrip's own read), and noteCapTrip rides the
    // tag: its failure is the read seam's line alone, never
    // a second "cap trip" line for the same touch.
    assert.equal(failed.length, 2);
    assert.ok(failed.every((line) => line.summary.startsWith("Session caps ledger read failed")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
