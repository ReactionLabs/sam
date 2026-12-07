import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { assertSubagentStatus, getSubagent, listSubagents, type Subagent } from "./subagents.js";

// Subagent status grading (gap found 2026-12-06, hourly
// run 01:04 EST, proven in that run's research):
// normalizeSubagent repairs only role and quiet, so
// status rode the registry fold ungraded while status
// IS the registry's classification (the pool used sum
// excludes only exactly "cancelled", the concurrency
// cap and the orphan sweep see only exactly "running",
// cancel refuses any non-"running" with "already
// <status>"). Beside one clean done record, records
// stored with status "DONE", 42, and "pending" read
// back raw, and a record stored with status "RUNNING"
// (in truth live) died on cancel with the false
// "Sub-agent is already RUNNING". The readers now
// grade every record they return beside the budget
// grade, and a grade failure propagates plainly - a
// shape failure is not a store failure, so no
// subagents-store-failed line is ledgered for it. The
// stored value never enters the error: it is a stored
// value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-subagent-status-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "sub-1", profile: "sam", parentId: null, depth: 1, prompt: "help",
    tools: [], budget: { rounds: 2, maxCalls: 5 }, status: "done",
    result: null, loopId: null, createdAt: "2026-12-06T00:00:00.000Z",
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

test("subagent-status-shape: the grade dies named on every status outside the five-word vocabulary", () => {
  for (const bad of ["RUNNING", "DONE", "Cancelled", "pending", "working", "", 42, 0, null, undefined, true, { s: "done" }, ["done"]]) {
    assert.throws(
      () => assertSubagentStatus(record({ status: bad }) as never),
      /Subagent status is not a known subagent status/,
    );
  }
  for (const good of ["running", "done", "failed", "cancelled", "interrupted"]) {
    assert.doesNotThrow(() => assertSubagentStatus(record({ status: good }) as never));
  }
});

test("subagent-status-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertSubagentStatus(record({ status: "running12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("running12345secret"),
  );
});

test("subagent-status-shape: a poisoned record fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ id: "sub-2", status: "DONE" })]);
    assert.throws(() => listSubagents(root), /Subagent status is not a known subagent status/);
    // The grade runs outside the store-touch try: a
    // shape failure is not a store failure and ledgers
    // no subagents-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "subagents-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent-status-shape: a folded live status dies named at the single-record read instead of reading back raw", () => {
  const root = scratch();
  try {
    seedRecords(root, [record({ id: "sub-live", status: "RUNNING" })]);
    assert.throws(() => getSubagent(root, "sub-live"), /Subagent status is not a known subagent status/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "subagents-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent-status-shape: a cancelled record is graded too, a torn row keeps its standing contract, and a clean registry reads back exact", () => {
  const root = scratch();
  try {
    // The grade runs over the whole registry read,
    // before any status filter: a cancelled record's
    // status never enters a consumer, but its shape is
    // still the registry's truth.
    seedRecords(root, [record({ status: "CANCELLED" })]);
    assert.throws(() => listSubagents(root), /Subagent status is not a known subagent status/);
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
    assert.equal(items[0].status, "done");
  } finally { rmSync(torn, { recursive: true, force: true }); }
});
