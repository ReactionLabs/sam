import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { getOpenLoop, listLoops, openLoop, rescheduleLoop, updateLoopAnswer, updateOpenLoop } from "./loops.js";
import { revisitDueLoops } from "./loop-revisit.js";

// Loop checks shape grading (gap found 2026-12-04, hourly run
// 15:04 EST, proven in this run's research): rescheduleLoop and
// updateLoopAnswer incremented checks with `(loop.checks ?? 0) + 1`,
// so a stored checks carried as the string "3" concatenated to
// "31" and then "311" and wrote the corruption back on every
// revisit - the count is the one field both mutations key on,
// and neither graded it. A present, non-null checks that is not
// a non-negative safe integer now dies on a named plain Error at
// the increment, before any field is mutated, so the corrupt row
// is never rewritten; absent or null keeps the standing
// count-from-zero read; and the revisit engine fails only the
// corrupt loop (loop-failed) instead of letting one bad row wedge
// the tick.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-loop-checks-shape-"));
}

function seedGood(root: string): string {
  return openLoop(root, { profile: "sam", question: "Is the stack restarted?", answer: "Not yet.", watchFor: "newest candidate advancing", dueInHours: 2 }).id;
}

/** Rewrite one stored loop's JSON through raw SQL, the shape
 *  a hand edit / migration / corrupt row leaves. */
function rewriteLoop(root: string, id: string, mutate: (loop: Record<string, unknown>) => void): void {
  const db = openDatabase(join(root, ".sam", "loops.db"));
  try {
    const row = db.prepare("SELECT data FROM open_loops WHERE id = ?").get(id) as { data: string };
    const loop = JSON.parse(row.data) as Record<string, unknown>;
    mutate(loop);
    db.prepare("UPDATE open_loops SET data = ? WHERE id = ?").run(JSON.stringify(loop), id);
  } finally { db.close(); }
}

const NOW = new Date("2026-11-02T00:00:00.000Z");

test("loop-checks-shape: a string checks dies named on reschedule and the row is never rewritten", () => {
  const root = scratch();
  try {
    const id = seedGood(root);
    rewriteLoop(root, id, l => { l.checks = "3"; });
    const before = getOpenLoop(root, id);
    assert.throws(() => rescheduleLoop(root, id, NOW), /Open loop checks is not a non-negative integer/);
    const after = getOpenLoop(root, id);
    assert.equal(after?.checks, "3", "the corrupt value stays put, never concatenated");
    assert.equal(after?.dueAt, before?.dueAt, "no field moved");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-checks-shape: a string checks dies named on updateLoopAnswer before the answer moves", () => {
  const root = scratch();
  try {
    const id = seedGood(root);
    rewriteLoop(root, id, l => { l.checks = "3"; });
    assert.throws(() => updateLoopAnswer(root, id, "It restarted.", NOW), /Open loop checks is not a non-negative integer/);
    const after = getOpenLoop(root, id);
    assert.equal(after?.checks, "3");
    assert.equal(after?.answer, "Not yet.", "the new answer never landed on a corrupt row");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-checks-shape: float and negative checks die named, null and absent count from zero, numeric counts", () => {
  const root = scratch();
  try {
    const floatId = seedGood(root);
    rewriteLoop(root, floatId, l => { l.checks = 1.5; });
    assert.throws(() => rescheduleLoop(root, floatId, NOW), /Open loop checks is not a non-negative integer/);
    const negId = seedGood(root);
    rewriteLoop(root, negId, l => { l.checks = -1; });
    assert.throws(() => updateLoopAnswer(root, negId, "Moved.", NOW), /Open loop checks is not a non-negative integer/);
    const nullId = seedGood(root);
    rewriteLoop(root, nullId, l => { l.checks = null; });
    assert.equal(rescheduleLoop(root, nullId, NOW)?.checks, 1);
    const absentId = seedGood(root);
    rewriteLoop(root, absentId, l => { delete l.checks; });
    assert.equal(rescheduleLoop(root, absentId, NOW)?.checks, 1);
    const numId = seedGood(root);
    rewriteLoop(root, numId, l => { l.checks = 3; });
    assert.equal(rescheduleLoop(root, numId, NOW)?.checks, 4);
    assert.equal(updateLoopAnswer(root, numId, "Moved.", NOW)?.checks, 5);
    assert.equal(getOpenLoop(root, numId)?.checks, 5, "numeric counts add, never concatenate");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-checks-shape: the revisit engine fails only the corrupt loop and still revisits the good one", async () => {
  const root = scratch();
  try {
    const db = new ChatStore(root);
    let chatId: string;
    try { chatId = db.create("Main chat", null).id; } finally { db.close(); }
    const bad = openLoop(root, { profile: "sam", chatId, question: "Is the stack restarted?", answer: "Not yet.", watchFor: "newest candidate advancing", dueInHours: 2 });
    const good = openLoop(root, { profile: "sam", chatId, question: "Did the key land?", answer: "Not yet.", watchFor: "the vault write", dueInHours: 2 });
    for (const id of [bad.id, good.id]) {
      updateOpenLoop(root, id, { dueAt: new Date(Date.now() - 60_000).toISOString() });
    }
    rewriteLoop(root, bad.id, l => { l.checks = "3"; });
    const r = await revisitDueLoops(root, { runTurn: async () => "UNCHANGED" });
    assert.deepEqual(r.checked.sort(), [bad.id, good.id].sort());
    assert.deepEqual(r.failed, [bad.id], "only the corrupt loop fails");
    assert.deepEqual(r.changed, []);
    const badAfter = getOpenLoop(root, bad.id);
    assert.equal(badAfter?.checks, "3", "the corrupt row was never rewritten");
    assert.ok(Date.parse(badAfter?.dueAt ?? "") < Date.now(), "its dueAt never moved out");
    const goodAfter = getOpenLoop(root, good.id);
    assert.equal(goodAfter?.checks, 1, "the good loop still rescheduled");
    assert.ok(Date.parse(goodAfter?.dueAt ?? "") > Date.now());
    assert.ok(
      readActivity(root, 50).some(a => a.kind === "loop-failed" && a.summary.includes("Open loop checks is not a non-negative integer")),
      "the failure is ledgered named, not swallowed",
    );
    assert.equal(listLoops(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-checks-shape: a corrupt row on a failed re-check also fails only its own loop", async () => {
  const root = scratch();
  try {
    const db = new ChatStore(root);
    let chatId: string;
    try { chatId = db.create("Main chat", null).id; } finally { db.close(); }
    const bad = openLoop(root, { profile: "sam", chatId, question: "Is the stack restarted?", answer: "Not yet.", watchFor: "newest candidate advancing", dueInHours: 2 });
    const good = openLoop(root, { profile: "sam", chatId, question: "Did the key land?", answer: "Not yet.", watchFor: "the vault write", dueInHours: 2 });
    for (const id of [bad.id, good.id]) {
      updateOpenLoop(root, id, { dueAt: new Date(Date.now() - 60_000).toISOString() });
    }
    rewriteLoop(root, bad.id, l => { l.checks = "3"; });
    const r = await revisitDueLoops(root, { runTurn: async () => { throw new Error("model down"); } });
    assert.deepEqual(r.failed.sort(), [bad.id, good.id].sort(), "both loops fail their own re-check");
    assert.equal(getOpenLoop(root, bad.id)?.checks, "3", "the corrupt row was never rewritten by the catch-path reschedule");
    assert.equal(getOpenLoop(root, good.id)?.checks, 1, "the good loop rescheduled through the catch path");
    const failed = readActivity(root, 50).filter(a => a.kind === "loop-failed");
    assert.equal(failed.length, 2);
    assert.ok(failed.some(a => a.summary.includes("Open loop checks is not a non-negative integer")), "the corrupt row's line names the checks shape");
    assert.ok(failed.some(a => a.summary.includes("model down")), "the good loop's line keeps the turn error");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
