import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { MemoryStore } from "./memory.js";
import { dueLoops, listLoops, openLoop, openLoopCount } from "./loops.js";
import { buildRecallBlock } from "./recall.js";
import { buildStatusPayload } from "./status.js";

// Loop read shape grading (gap found 2026-12-04, hourly run
// 15:04 EST): rowToLoop casts the stored JSON straight to
// OpenLoop, so a stored row whose profile is not a string,
// whose status is not "open" or "closed", or whose dueAt is
// not a string folded silently at the readers that compare
// those fields - a profile-filtered list read it as that
// profile holding no loops, a status-filtered read counted
// it as not-open, and dueLoops read it as never due, so a
// loop whose answer was past due never came up for its
// second answer and no surface said why. A present,
// non-null field of the wrong shape now dies on a named
// plain Error at the reader; an absent field keeps its
// standing read; and the dashboard status degrades the
// counts to zero instead of taking its payload down.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-loop-read-shape-"));
}

function seedGood(root: string, profile = "sam"): string {
  return openLoop(root, { profile, question: "Has the probe shipped?", answer: "Not yet.", watchFor: "the probe release", dueInHours: 24 }).id;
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

test("loop-read-shape: a wrong-case status dies named on a status-filtered read, never as not-open", () => {
  const root = scratch();
  try {
    seedGood(root);
    const bad = seedGood(root);
    rewriteLoop(root, bad, l => { l.status = "OPEN"; });
    assert.throws(() => listLoops(root, { status: "open" }), /Open loop status is not "open" or "closed"/);
    assert.throws(() => openLoopCount(root), /Open loop status is not "open" or "closed"/);
    assert.equal(listLoops(root).length, 2, "an unfiltered read still lists the row");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-read-shape: a numeric status dies named, an absent status keeps its standing filter-miss", () => {
  const root = scratch();
  try {
    seedGood(root);
    const numeric = seedGood(root);
    rewriteLoop(root, numeric, l => { l.status = 7; });
    assert.throws(() => listLoops(root, { status: "open" }), /Open loop status is not "open" or "closed"/);
    const absent = seedGood(root);
    rewriteLoop(root, absent, l => { delete l.status; });
    assert.throws(() => listLoops(root, { status: "open" }), /Open loop status is not "open" or "closed"/, "the numeric row still dies first");
    const clean = scratch();
    try {
      seedGood(clean);
      const missing = seedGood(clean);
      rewriteLoop(clean, missing, l => { delete l.status; });
      assert.equal(listLoops(clean, { status: "open" }).length, 1, "an absent status simply misses the filter");
      assert.equal(listLoops(clean).length, 2);
    } finally { rmSync(clean, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-read-shape: a numeric profile dies named on a profile-filtered read, never as no loops", () => {
  const root = scratch();
  try {
    seedGood(root);
    const bad = seedGood(root);
    rewriteLoop(root, bad, l => { l.profile = 42; });
    assert.throws(() => listLoops(root, { profile: "sam" }), /Open loop profile is not a string/);
    assert.equal(listLoops(root).length, 2, "an unfiltered read still lists the row");
    rewriteLoop(root, bad, l => { l.profile = "sam"; });
    assert.equal(listLoops(root, { profile: "sam" }).length, 2, "the read recovers once the row is fixed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-read-shape: a numeric dueAt dies named in dueLoops, never as never-due", () => {
  const root = scratch();
  try {
    const good = seedGood(root);
    rewriteLoop(root, good, l => { l.dueAt = new Date(Date.now() - 3_600_000).toISOString(); });
    const bad = seedGood(root);
    rewriteLoop(root, bad, l => { l.dueAt = 42; });
    assert.throws(() => dueLoops(root), /Open loop dueAt is not a string/);
    assert.equal(listLoops(root, { status: "open" }).length, 2, "the status read is untouched by the dueAt shape");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-read-shape: an absent or null dueAt keeps its standing never-due read", () => {
  const root = scratch();
  try {
    const absent = seedGood(root);
    rewriteLoop(root, absent, l => { delete l.dueAt; });
    const nulled = seedGood(root);
    rewriteLoop(root, nulled, l => { l.dueAt = null; });
    assert.deepEqual(dueLoops(root), [], "no due date is never due, as before");
    assert.equal(openLoopCount(root), 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-read-shape: a good past-due loop still reads due, the control", () => {
  const root = scratch();
  try {
    const good = seedGood(root);
    rewriteLoop(root, good, l => { l.dueAt = new Date(Date.now() - 3_600_000).toISOString(); });
    const due = dueLoops(root);
    assert.equal(due.length, 1);
    assert.equal(due[0].id, good);
    assert.equal(openLoopCount(root), 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-read-shape: recall catches the reader's named error in its loops section, one line, rest assembles", () => {
  const root = scratch();
  try {
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try {
      store.add({ kind: "decision", source: "sam-saved", scope: "core", content: "The paper trading briefing format is counts first, no invented totals." });
    } finally { store.close(); }
    seedGood(root);
    const bad = seedGood(root);
    rewriteLoop(root, bad, l => { l.status = "OPEN"; });
    const block = buildRecallBlock(root, { actor: "sam", message: "morning", sessionStart: true });
    assert.ok(!block.includes("Has the probe shipped?"), "the loops section drops all-or-nothing on the named error");
    assert.match(block, /counts first/, "the decisions section still assembles below it");
    const failed = readActivity(root, 100, { kind: "recall-failed" });
    assert.equal(failed.length, 1, "exactly one recall-failed line for the loops section");
    assert.match(failed[0].summary, /Open loop status is not "open" or "closed"/);
    assert.equal(readActivity(root, 100, { kind: "loop-store-failed" }).length, 0, "no store-failed line: a shape failure is not a store failure");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-read-shape: the dashboard status degrades the loop counts to zero instead of failing", () => {
  const root = scratch();
  try {
    const good = seedGood(root);
    rewriteLoop(root, good, l => { l.dueAt = new Date(Date.now() - 3_600_000).toISOString(); });
    const clean = buildStatusPayload(root);
    assert.deepEqual(clean.loops, { open: 1, due: 1 });
    const bad = seedGood(root);
    rewriteLoop(root, bad, l => { l.status = "OPEN"; });
    const degraded = buildStatusPayload(root);
    assert.deepEqual(degraded.loops, { open: 0, due: 0 }, "the counts degrade, the payload still builds");
    assert.equal(degraded.ok, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
