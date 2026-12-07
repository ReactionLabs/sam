import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { assertOrchestrationJobStatus, assertOrchestrationLaneStatus, getJob, listJobs, listLanes, type Lane, type OrchestrationJob } from "./orchestration.js";

// Orchestration status grading (gap found 2026-12-06,
// hourly run 06:04 EST, proven in that run's research):
// readJobs / readLanes cast each parsed row straight to
// OrchestrationJob / Lane, so EVERY classification field
// on both records rode the fold ungraded - the job
// status, and each lane's status, kind, and verdict -
// while those fields ARE the store's classification:
// runJob works only exactly "planned" lanes, treats only
// exactly "done" / "failed" as terminal, fails only
// exactly "planned" / "assigned" / "working" as stuck,
// gates dependencies and the consolidated result on
// exactly "done" with verdict exactly "verified", and
// dispatches coordinate lanes by exact kind. Beside one
// clean planned job, a job stored "PLANNED" and a lane
// stored "DONE" / "VERIFIED" read back raw: the folded
// lane was neither runnable nor terminal nor stuck, so
// its job would close around a lane that never ran and
// count nothing it did as landed. The readers now grade
// every record they return and a grade failure rides
// the store's validation exemption - a shape failure is
// not a store failure, so no orchestration-failed line
// is ledgered for it. The stored value never enters the
// error: it is a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-orchestration-job-status-shape-"));
}

function lane(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "lane-1", jobId: "job-1", name: "build it", kind: "build",
    goal: "the goal", doneLooksLike: "done", notDoneLooksLike: "not done",
    landsAt: "the branch", tools: [], facts: [], lawLines: [], dependsOn: [],
    verify: null, depth: 1, parentLaneId: null, status: "planned",
    workerId: null, attempts: 0, result: null, verdict: null,
    verdictReasons: null, blocker: null, budget: { rounds: 2, maxCalls: 6 },
    createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z",
    ...over,
  };
}

function job(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "job-1", profile: "sam", ask: "do the things", status: "planned",
    consolidated: null, createdAt: "2026-12-06T00:00:00.000Z", finishedAt: null,
    ...over,
  };
}

/** Write records straight into the registry, the shape
 *  a pre-grade record or a hand edit leaves. */
function seedRecords(root: string, jobs: Array<Record<string, unknown>>, lanes: Array<Record<string, unknown>> = []): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "orchestration.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS orch_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS orch_lanes (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, data TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS orch_refusals (id TEXT PRIMARY KEY, data TEXT NOT NULL);");
    const ij = db.prepare("INSERT INTO orch_jobs (id, data) VALUES (?, ?)");
    for (const r of jobs) ij.run(String(r.id), JSON.stringify(r));
    const il = db.prepare("INSERT INTO orch_lanes (id, job_id, data) VALUES (?, ?, ?)");
    for (const r of lanes) il.run(String(r.id), String(r.jobId), JSON.stringify(r));
  } finally { db.close(); }
}

test("orchestration-job-status-shape: the grade dies named on every job status outside the vocabulary", () => {
  for (const bad of ["PLANNED", "Running", "DONE", "queued", "complete", "", 42, 0, null, undefined, true, { s: "planned" }, ["planned"]]) {
    assert.throws(
      () => assertOrchestrationJobStatus(job({ status: bad }) as never),
      /Orchestration job status is not a known orchestration status/,
    );
  }
  for (const good of ["planned", "running", "done", "partial", "blocked"]) {
    assert.doesNotThrow(() => assertOrchestrationJobStatus(job({ status: good }) as never));
  }
});

test("orchestration-job-status-shape: the grade dies named on every lane status, kind, and verdict outside their vocabularies", () => {
  for (const bad of ["PLANNED", "DONE", "queued", "working ", "", 42, null, undefined, true]) {
    assert.throws(
      () => assertOrchestrationLaneStatus(lane({ status: bad }) as never),
      /Orchestration lane status is not a known orchestration lane status/,
    );
  }
  for (const good of ["planned", "assigned", "working", "verifying", "done", "failed", "replaced"]) {
    assert.doesNotThrow(() => assertOrchestrationLaneStatus(lane({ status: good }) as never));
  }
  for (const bad of ["BUILD", "Research", "coordinator", "", 42, null, undefined]) {
    assert.throws(
      () => assertOrchestrationLaneStatus(lane({ kind: bad }) as never),
      /Orchestration lane kind is not a known orchestration lane kind/,
    );
  }
  for (const good of ["research", "build", "verify", "coordinate", "general"]) {
    assert.doesNotThrow(() => assertOrchestrationLaneStatus(lane({ kind: good }) as never));
  }
  for (const bad of ["VERIFIED", "Verified", "passed", "", 42, true]) {
    assert.throws(
      () => assertOrchestrationLaneStatus(lane({ status: "done", verdict: bad }) as never),
      /Orchestration lane verdict is not a known orchestration lane verdict/,
    );
  }
  for (const good of ["verified", "unverified", "rejected", null]) {
    assert.doesNotThrow(() => assertOrchestrationLaneStatus(lane({ status: "done", verdict: good }) as never));
  }
});

test("orchestration-job-status-shape: the grade's errors never carry the stored value", () => {
  assert.throws(
    () => assertOrchestrationJobStatus(job({ status: "PLANNED-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("PLANNED-secret-value"),
  );
  assert.throws(
    () => assertOrchestrationLaneStatus(lane({ status: "DONE-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("DONE-secret-value"),
  );
  assert.throws(
    () => assertOrchestrationLaneStatus(lane({ verdict: "VERIFIED-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("VERIFIED-secret-value"),
  );
});

test("orchestration-job-status-shape: a folded job or lane fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    seedRecords(root, [job(), job({ id: "job-2", status: "PLANNED" })]);
    assert.throws(() => listJobs(root), /Orchestration job status is not a known orchestration status/);
    // The grade rides the store's validation exemption:
    // a shape failure is not a store failure and ledgers
    // no orchestration-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "orchestration-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const foldedLane = scratch();
  try {
    seedRecords(foldedLane, [job()], [lane({ status: "DONE", verdict: "VERIFIED" })]);
    assert.throws(() => listLanes(foldedLane, "job-1"), /Orchestration lane status is not a known orchestration lane status/);
    assert.equal(readActivity(foldedLane, Number.MAX_SAFE_INTEGER, { kind: "orchestration-failed" }).length, 0);
  } finally { rmSync(foldedLane, { recursive: true, force: true }); }
});

test("orchestration-job-status-shape: a misshapen status dies named at the single-job read, a clean registry reads back exactly, and a torn row keeps its standing contract", () => {
  const root = scratch();
  try {
    seedRecords(root, [job({ status: 42 })]);
    assert.throws(() => getJob(root, "job-1"), /Orchestration job status is not a known orchestration status/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRecords(clean, [
      job(),
      job({ id: "job-2", status: "running" }),
      job({ id: "job-3", status: "done" }),
      job({ id: "job-4", status: "partial" }),
      job({ id: "job-5", status: "blocked" }),
    ], [
      lane(),
      lane({ id: "lane-2", status: "done", verdict: "verified" }),
      lane({ id: "lane-3", status: "failed", verdict: "rejected" }),
    ]);
    const items = listJobs(clean) as OrchestrationJob[];
    assert.equal(items.length, 5);
    assert.deepEqual(items.map(j => j.status), ["planned", "running", "done", "partial", "blocked"]);
    const lanes = listLanes(clean, "job-1") as Lane[];
    assert.equal(lanes.length, 3);
    assert.deepEqual(lanes.map(l => l.status), ["planned", "done", "failed"]);
    assert.equal(getJob(clean, "job-3")?.status, "done");
    assert.equal(getJob(clean, "no-such-job"), null);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "orchestration-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
  const torn = scratch();
  try {
    mkdirSync(join(torn, ".sam"), { recursive: true });
    const db = openDatabase(join(torn, ".sam", "orchestration.db"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS orch_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS orch_lanes (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, data TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS orch_refusals (id TEXT PRIMARY KEY, data TEXT NOT NULL);");
      db.prepare("INSERT INTO orch_jobs (id, data) VALUES (?, ?)").run("torn-1", "{not json");
      db.prepare("INSERT INTO orch_jobs (id, data) VALUES (?, ?)").run("job-1", JSON.stringify(job()));
    } finally { db.close(); }
    const items = listJobs(torn) as OrchestrationJob[];
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "job-1");
  } finally { rmSync(torn, { recursive: true, force: true }); }
});
