import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { assertSubagentBudget, listSubagents, spawnPoolRemaining, type Subagent } from "./subagents.js";

// Subagent budget grading (gap found 2026-12-05, hourly
// run 18:04 EST, proven in that run's research):
// rowToSubagent cast each stored row straight to
// Subagent, so budget.rounds and budget.maxCalls rode
// the spawn-pool fold ungraded while scopeUsed sums
// both raw and spawnPoolRemaining / carveBudget decide
// from those sums whether another helper may be hired.
// Beside one clean done carve of 2 rounds / 5 calls
// from the 6 / 16 parent pool (remaining 4 / 11),
// rounds stored as "abc" read remaining rounds as NaN
// (the pool comparison never fires), rounds stored as
// -100 read remaining as 106, maxCalls stored as
// "5000" folded digit-wise, and a record with no
// budget died on a raw TypeError naming no field. The
// readers now grade every record they return and a
// grade failure propagates plainly - a shape failure
// is not a store failure, so no subagents-store-failed
// line is ledgered for it. The stored value never
// enters the error: it is a stored value, not a shape
// fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-subagent-budget-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "sub-1", profile: "sam", parentId: null, depth: 1, prompt: "help",
    tools: [], budget: { rounds: 2, maxCalls: 5 }, status: "done",
    result: null, loopId: null, createdAt: "2026-12-05T00:00:00.000Z",
    finishedAt: null, chatId: null, role: "task", quiet: false, ...over,
  };
}

/** Write records straight into the registry, the shape
 *  a pre-grade record or a hand edit leaves. */
function seedRecords(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "subagent-registry.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS subagents (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    const ins = db.prepare("INSERT INTO subagents (id, data) VALUES (?, ?)");
    for (const r of rows) ins.run(String(r.id), JSON.stringify(r));
  } finally { db.close(); }
}

test("subagent-budget-shape: the grade dies named on every budget count that is not a non-negative integer", () => {
  for (const bad of ["abc", "5", 2.5, -1, -100, NaN, Infinity, null, undefined, true, { n: 2 }, [2]]) {
    assert.throws(
      () => assertSubagentBudget(record({ budget: { rounds: bad, maxCalls: 5 } }) as never),
      /Subagent budget rounds is not a non-negative integer/,
    );
    assert.throws(
      () => assertSubagentBudget(record({ budget: { rounds: 2, maxCalls: bad } }) as never),
      /Subagent budget maxCalls is not a non-negative integer/,
    );
  }
  // A missing budget entirely is the rounds grade, not
  // a raw TypeError from inside the accounting.
  assert.throws(
    () => assertSubagentBudget(record({ budget: undefined }) as never),
    /Subagent budget rounds is not a non-negative integer/,
  );
  assert.throws(
    () => assertSubagentBudget(record({ budget: null }) as never),
    /Subagent budget rounds is not a non-negative integer/,
  );
  // Rounds grades first when both fields are misshapen.
  assert.throws(
    () => assertSubagentBudget(record({ budget: { rounds: "x", maxCalls: "y" } }) as never),
    /Subagent budget rounds is not a non-negative integer/,
  );
  for (const good of [0, 1, 2, 6, 16, 999999]) {
    assert.doesNotThrow(() => assertSubagentBudget(record({ budget: { rounds: good, maxCalls: good } }) as never));
  }
});

test("subagent-budget-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertSubagentBudget(record({ budget: { rounds: "abc12345secret", maxCalls: 5 } }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("subagent-budget-shape: a poisoned carve fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ id: "sub-2", budget: { rounds: "abc", maxCalls: 5 } })]);
    assert.throws(() => listSubagents(root), /Subagent budget rounds is not a non-negative integer/);
    // The grade runs outside the store-touch try: a
    // shape failure is not a store failure and ledgers
    // no subagents-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "subagents-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent-budget-shape: a negative carve dies named instead of inflating the pool, and a clean registry reads its exact remaining pool", () => {
  const root = scratch();
  try {
    seedRecords(root, [record({ budget: { rounds: -100, maxCalls: 5 } })]);
    assert.throws(() => listSubagents(root), /Subagent budget rounds is not a non-negative integer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRecords(clean, [record()]);
    const remaining = spawnPoolRemaining(listSubagents(clean), "sam");
    assert.equal(remaining.rounds, 4);
    assert.equal(remaining.maxCalls, 11);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "subagents-store-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("subagent-budget-shape: a cancelled record is graded too, and a torn row keeps its standing contract", () => {
  const root = scratch();
  try {
    // The grade runs over the whole registry read,
    // before any status filter: a cancelled record's
    // budget never enters the used sum, but its shape
    // is still the registry's truth.
    seedRecords(root, [record({ status: "cancelled", budget: { rounds: 2, maxCalls: "5000" } })]);
    assert.throws(() => listSubagents(root), /Subagent budget maxCalls is not a non-negative integer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const torn = scratch();
  try {
    mkdirSync(join(torn, ".sam"), { recursive: true });
    const db = openDatabase(join(torn, ".sam", "subagent-registry.db"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS subagents (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
      db.prepare("INSERT INTO subagents (id, data) VALUES (?, ?)").run("torn-1", "{not json");
      db.prepare("INSERT INTO subagents (id, data) VALUES (?, ?)").run("sub-1", JSON.stringify(record()));
    } finally { db.close(); }
    const items = listSubagents(torn) as Subagent[];
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "sub-1");
  } finally { rmSync(torn, { recursive: true, force: true }); }
});
