import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { openDatabase } from "./sqlite.js";
import {
  addHeartbeatJob, addScheduledJob, assertHeartbeatJobId, heartbeatJobs,
  runHeartbeat, updateHeartbeatJob, type HeartbeatJob,
} from "./heartbeat.js";

// Id shape grading (gap found 2026-12-06, hourly run
// 11:04 EST): heartbeatJobs reads each row's JSON
// payload straight to HeartbeatJob and never compares
// the payload id with the row's own id column, and the
// tick rode job.id raw into the ran set, the closing
// updateJobRow WHERE clause, one-shot retirement, the
// P3 state outputs map key, and the outbox record's
// jobId, so a stored id carried as 42 read back raw,
// the job ran, and its lastRun never persisted (the
// update's WHERE keyed on 42 matches no row), so it
// refired every tick forever; a null id stranded a
// one-shot the same way, and an object id keyed the
// outputs map under "[object Object]" (scratch proof
// against the built dist: the bad job ran on tick 1,
// its raw-store lastRun stayed at the stored past
// instant, and it alone refired on tick 2; the clean
// control advanced and stayed quiet). The writers
// grade the shape by construction (createJob mints
// randomUUID; the legacy migration guard refuses a
// non-string or empty id). The tick now grades the id
// for every due job after the name grade and before
// the routing comparison, isolated exactly like a name
// grade failure: one heartbeat-failed line naming the
// field, no lastRun advance, no one-shot retirement,
// no turn spent, no script run. Id is a required field
// on every job, so an absent or null id is misshapen,
// not a standing read.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-id-grade-"));
}

const past = new Date(Date.now() - 2 * 3600 * 1000).toISOString();

function job(over: Record<string, unknown> = {}): HeartbeatJob {
  return {
    id: "j1", name: "job-one", minutes: 30, profile: "trading",
    prompt: "check", channelId: null, enabled: true, lastRun: past, ...over,
  } as HeartbeatJob;
}

function misshapen(value: unknown): HeartbeatJob {
  return value as unknown as HeartbeatJob;
}

/** Rewrite one stored job's JSON through raw SQL, the shape a
 *  hand edit / migration / corrupt row leaves. The row's own
 *  id column keeps the real id; only the payload id changes. */
function rewriteJob(root: string, id: string, mutate: (job: Record<string, unknown>) => void): void {
  const db = openDatabase(join(root, ".sam", "heartbeat-jobs.db"));
  try {
    const row = db.prepare("SELECT data FROM heartbeat_jobs WHERE id = ?").get(id) as { data: string };
    const stored = JSON.parse(row.data) as Record<string, unknown>;
    mutate(stored);
    db.prepare("UPDATE heartbeat_jobs SET data = ? WHERE id = ?").run(JSON.stringify(stored), id);
  } finally { db.close(); }
}

test("heartbeat-job-id-grade: the grade dies named on every id outside the writers' shape", () => {
  for (const bad of [42, true, { id: "j1" }, ["j1"], null, ""]) {
    assert.throws(() => assertHeartbeatJobId(job({ id: bad })), /Heartbeat job id is not a valid heartbeat job id/);
  }
  // Id is required on every job: an absent id is
  // misshapen too, not a standing read.
  const absent = job();
  delete (absent as unknown as Record<string, unknown>).id;
  assert.throws(() => assertHeartbeatJobId(misshapen(absent)), /Heartbeat job id is not a valid heartbeat job id/);
});

test("heartbeat-job-id-grade: the writers' own id shapes pass the grade", () => {
  for (const good of ["j1", "9c03f012-8136-4ca1-9d5c-b494a82725c7", "a"]) {
    assert.doesNotThrow(() => assertHeartbeatJobId(job({ id: good })));
  }
});

test("heartbeat-job-id-grade: the tick fails only the misshapen job, the good due job behind it still runs and advances", async () => {
  const root = scratch();
  try {
    const bad = addHeartbeatJob(root, "bad-id", 30, "trading", "Bad job");
    rewriteJob(root, bad.id, (stored) => { stored.id = 42; stored.lastRun = past; });
    const good = addHeartbeatJob(root, "good-job", 30, "trading", "Good job");
    updateHeartbeatJob(root, good.id, { lastRun: past });
    const turns: string[] = [];
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async (_id: string, content: string) => { turns.push(content); return "All quiet."; },
      runScript: async () => ({ stdout: "", code: 0 }),
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(!result.stageFailures.includes("jobs"));
    assert.ok(result.ran.includes("good-job"));
    assert.ok(result.failed.includes("bad-id"));
    assert.ok(!result.ran.includes("bad-id"));
    // No turn ran on the bad job's prompt.
    assert.deepEqual(turns, ["Good job"]);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-id' failed: Heartbeat job id is not a valid heartbeat job id/);
    assert.equal(failed[0].actor, "trading");
    // The misshapen stored value never enters the line.
    assert.ok(!failed[0].summary.includes("42"));
    // No turn-failed line is manufactured for a turn that never happened.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "turn-failed" }).length, 0);
    // The misshapen job did not run: its lastRun never advanced,
    // while the good job's did.
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.name === "bad-id")?.lastRun, past);
    assert.notEqual(after.find((j) => j.id === good.id)?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-id-grade: a misshapen one-shot job is neither fired nor retired", async () => {
  const root = scratch();
  try {
    const onceAt = new Date(Date.now() - 3600 * 1000).toISOString();
    const bad = addHeartbeatJob(root, "bad-once", 30, "trading", "Bad once job");
    rewriteJob(root, bad.id, (stored) => { stored.id = null; stored.onceAt = onceAt; stored.lastRun = null; });
    let turns = 0;
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { turns++; return "All quiet."; },
      runScript: async () => ({ stdout: "", code: 0 }),
    };
    const result = await runHeartbeat(root, deps);
    assert.equal(turns, 0);
    assert.ok(result.failed.includes("bad-once"));
    // The job is still in the store with lastRun untouched: the
    // next tick complains again until the row is fixed.
    const after = heartbeatJobs(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].lastRun, null);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat job id is not a valid heartbeat job id/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-id-grade: the grade is job-level - a misshapen id on a script job dies named before its script runs, an exact-id script job still runs", async () => {
  const root = scratch();
  try {
    const bad = addScheduledJob(root, { name: "bad-script", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, bad.id, (stored) => { stored.id = { x: 1 }; stored.lastRun = past; });
    const scripted = addScheduledJob(root, { name: "scripted", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, scripted.id, (stored) => { stored.lastRun = past; });
    let turns = 0;
    let scripts = 0;
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { turns++; return "All quiet."; },
      runScript: async () => { scripts++; return { stdout: "", code: 0 }; },
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(result.failed.includes("bad-script"));
    assert.ok(result.unchanged.includes("scripted"));
    // The script path writes under the id too, so the
    // misshapen script job reached neither path.
    assert.equal(turns, 0);
    assert.equal(scripts, 1);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-script' failed: Heartbeat job id is not a valid heartbeat job id/);
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.name === "bad-script")?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
