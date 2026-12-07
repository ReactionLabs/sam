import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { assertTeamRunStatus, listTeamRuns, teamStatus, type TeamRunRecord } from "./team-runtime.js";

// Team run status grading (gap found 2026-12-06, hourly
// run 07:04 EST, proven in that run's research): readRuns
// folded each stored row through the generic
// rowToRecord<T> cast straight to TeamRunRecord, so BOTH
// classification fields on the run record rode the fold
// ungraded - the run status and the run verdict - while
// those fields ARE the record's classification: the CLI
// review list door and team status print the status and
// verdict raw, review show reads the run back through
// listTeamRuns, and runStandingTeam's closing accounting
// compares the status by exact string. Beside one clean
// done run, a run stored "DONE" / "APPROVED" and a run
// stored with status 42 read back raw: the folded run was
// neither "done" nor "running" to any exact-match reader.
// The reader now grades every record it returns and the
// grade propagates plainly (this store has no
// store-failure ledger seam for team.db). The stored
// value never enters the error: it is a stored value,
// not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-team-run-status-shape-"));
}

function run(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "run-1", lead: "sam", task: "the task", status: "done",
    worker: "builder-1", reviewer: "reviewer-1", workerModel: "m1", reviewerModel: "m2",
    rounds: 1, calls: 3, budget: { maxRounds: 3, maxCalls: 8 },
    verdict: "approve", result: "the result",
    createdAt: "2026-12-06T00:00:00.000Z", finishedAt: "2026-12-06T00:01:00.000Z", chatId: null,
    ...over,
  };
}

/** Write records straight into the registry, the shape
 *  a pre-grade record or a hand edit leaves. */
function seedRuns(root: string, runs: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "team.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS team_members (id TEXT PRIMARY KEY, data TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS team_runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);");
    const ins = db.prepare("INSERT INTO team_runs (id, data) VALUES (?, ?)");
    for (const r of runs) ins.run(String(r.id), JSON.stringify(r));
  } finally { db.close(); }
}

test("team-run-status-shape: the grade dies named on every run status outside the vocabulary", () => {
  for (const bad of ["DONE", "Running", "BLOCKED", "queued", "complete", "", 42, 0, null, undefined, true, { s: "done" }, ["done"]]) {
    assert.throws(
      () => assertTeamRunStatus(run({ status: bad }) as never),
      /Team run status is not a known team run status/,
    );
  }
  for (const good of ["running", "done", "blocked", "failed"]) {
    assert.doesNotThrow(() => assertTeamRunStatus(run({ status: good }) as never));
  }
});

test("team-run-status-shape: the grade dies named on every run verdict outside the vocabulary", () => {
  for (const bad of ["APPROVED", "Approve", "request_changes", "passed", "", 42, true, { v: "approve" }]) {
    assert.throws(
      () => assertTeamRunStatus(run({ verdict: bad }) as never),
      /Team run verdict is not a known team run verdict/,
    );
  }
  for (const good of ["approve", "request-changes", null]) {
    assert.doesNotThrow(() => assertTeamRunStatus(run({ verdict: good }) as never));
  }
});

test("team-run-status-shape: the grade's errors never carry the stored value", () => {
  assert.throws(
    () => assertTeamRunStatus(run({ status: "DONE-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("DONE-secret-value"),
  );
  assert.throws(
    () => assertTeamRunStatus(run({ verdict: "APPROVED-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("APPROVED-secret-value"),
  );
});

test("team-run-status-shape: a folded run fails the registry read named at both fold consumers", () => {
  const root = scratch();
  try {
    seedRuns(root, [run(), run({ id: "run-2", status: "DONE", verdict: "APPROVED" })]);
    assert.throws(() => listTeamRuns(root), /Team run status is not a known team run status/);
    assert.throws(() => teamStatus(root), /Team run status is not a known team run status/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const foldedVerdict = scratch();
  try {
    seedRuns(foldedVerdict, [run({ verdict: "APPROVED" })]);
    assert.throws(() => listTeamRuns(foldedVerdict), /Team run verdict is not a known team run verdict/);
  } finally { rmSync(foldedVerdict, { recursive: true, force: true }); }
});

test("team-run-status-shape: a clean registry reads back exactly, and a torn row keeps its standing contract", () => {
  const clean = scratch();
  try {
    seedRuns(clean, [
      run(),
      run({ id: "run-2", status: "running", verdict: null }),
      run({ id: "run-3", status: "blocked", verdict: "request-changes" }),
      run({ id: "run-4", status: "failed", verdict: null }),
    ]);
    const items = listTeamRuns(clean) as TeamRunRecord[];
    assert.equal(items.length, 4);
    assert.deepEqual(items.map(r => r.status), ["done", "running", "blocked", "failed"]);
    assert.deepEqual(items.map(r => r.verdict), ["approve", null, "request-changes", null]);
    assert.equal(teamStatus(clean).runs.length, 4);
  } finally { rmSync(clean, { recursive: true, force: true }); }
  const torn = scratch();
  try {
    mkdirSync(join(torn, ".sam"), { recursive: true });
    const db = openDatabase(join(torn, ".sam", "team.db"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS team_members (id TEXT PRIMARY KEY, data TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS team_runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);");
      db.prepare("INSERT INTO team_runs (id, data) VALUES (?, ?)").run("torn-1", "{not json");
      db.prepare("INSERT INTO team_runs (id, data) VALUES (?, ?)").run("run-1", JSON.stringify(run()));
    } finally { db.close(); }
    const items = listTeamRuns(torn) as TeamRunRecord[];
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "run-1");
  } finally { rmSync(torn, { recursive: true, force: true }); }
});
