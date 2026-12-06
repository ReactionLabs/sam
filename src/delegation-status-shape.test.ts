import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { assertDelegationStatus, getDelegation, listDelegations, updateDelegation, type Delegation } from "./coding-operatives.js";

// Delegation status grading (gap found 2026-12-06,
// hourly run 02:04 EST, proven in that run's research):
// rowToDelegation cast each stored row straight to
// Delegation, so status rode the fold ungraded while
// status IS the store's classification
// (runApprovedDelegation refuses to run only exactly
// "cancelled"; cancelDelegation refuses only exactly
// "done" / "failed" / "cancelled"). Beside one clean
// done record, records stored with status "DONE", 42,
// and "pendingg" read back raw; cancel on the folded
// "DONE" SUCCEEDED and rewrote the finished job to
// cancelled; and a folded "CANCELLED" read back raw, so
// the run's cancelled check would miss it and a
// cancelled job would run. The readers now grade every
// parsed record, and the grade propagates plainly (this
// store has no store-failure ledger seam). The stored
// value never enters the error.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-delegation-status-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "del-1", actionId: null, adapter: "codex", repo: "/tmp", branch: "dip/x",
    prompt: "do it", actor: "sam", chatId: null, operativeId: null, leaseId: null,
    status: "done", timeoutMs: 60_000, createdAt: "2026-12-06T00:00:00.000Z",
    startedAt: null, finishedAt: null, exitCode: 0, timedOut: false,
    diffStat: null, testResult: null, worktree: null, summary: null,
    auth: { binEnv: "SAM_CODEX_BIN", keyEnv: "CODEX_API_KEY", key: "absent" },
    ...over,
  };
}

function seedRecords(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "delegations.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS delegations (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    const ins = db.prepare("INSERT INTO delegations (id, data) VALUES (?, ?)");
    for (const r of rows) ins.run(String(r.id), JSON.stringify(r));
  } finally { db.close(); }
}

test("delegation-status-shape: the grade dies named on every status outside the five-word vocabulary", () => {
  for (const bad of ["DONE", "PENDING", "Cancelled", "working", "", 42, 0, null, undefined, true, { s: "done" }, ["done"]]) {
    assert.throws(
      () => assertDelegationStatus(record({ status: bad }) as never),
      /Delegation status is not a known delegation status/,
    );
  }
  for (const good of ["pending", "running", "done", "failed", "cancelled"]) {
    assert.doesNotThrow(() => assertDelegationStatus(record({ status: good }) as never));
  }
});

test("delegation-status-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertDelegationStatus(record({ status: "done12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("done12345secret"),
  );
});

test("delegation-status-shape: a poisoned record fails the registry read named", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ id: "del-2", status: "DONE" })]);
    assert.throws(() => listDelegations(root), /Delegation status is not a known delegation status/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegation-status-shape: a folded cancelled status dies named at the single-record read instead of reading back raw", () => {
  const root = scratch();
  try {
    seedRecords(root, [record({ id: "del-can", status: "CANCELLED" })]);
    assert.throws(() => getDelegation(root, "del-can"), /Delegation status is not a known delegation status/);
    assert.throws(() => updateDelegation(root, "del-can", { summary: "x" }), /Delegation status is not a known delegation status/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegation-status-shape: a cancelled record is graded too, a torn row keeps its standing contract, and a clean registry reads back exact", () => {
  const root = scratch();
  try {
    seedRecords(root, [record({ status: "CANCELLED" })]);
    assert.throws(() => listDelegations(root), /Delegation status is not a known delegation status/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const torn = scratch();
  try {
    mkdirSync(join(torn, ".sam"), { recursive: true });
    const db = openDatabase(join(torn, ".sam", "delegations.db"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS delegations (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
      db.prepare("INSERT INTO delegations (id, data) VALUES (?, ?)").run("torn-1", "{not json");
      db.prepare("INSERT INTO delegations (id, data) VALUES (?, ?)").run("del-1", JSON.stringify(record()));
    } finally { db.close(); }
    const items = listDelegations(torn) as Delegation[];
    assert.equal(items.length, 1);
    assert.equal(items[0].status, "done");
  } finally { rmSync(torn, { recursive: true, force: true }); }
});
