import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { openDatabase } from "./sqlite.js";
import {
  addHeartbeatJob, addScheduledJob, assertHeartbeatJobScript, heartbeatJobs,
  runHeartbeat, updateHeartbeatJob, type HeartbeatJob,
} from "./heartbeat.js";

// Execution-seam shape grading (gap found 2026-12-05, hourly
// run 01:04 EST, proven in that run's research): heartbeatJobs
// casts each stored row's JSON straight to HeartbeatJob and
// the tick's script path handed job.script to the script
// runner with no grade (job.script??"" masks only nullish
// values), so a stored script carried as a non-string reached
// scriptArgv raw and died on "Unknown script '42'..." - the
// stored value echoed into the ledger, the failure dressed
// as an ordinary script failure, and the script-path catch
// advanced lastRun (a one-shot would even retire), burying
// the defect after one complaint. The script path now grades
// the script before the runner and isolates a grade failure
// exactly like a due-check grade failure: one heartbeat-failed
// line naming the field, no lastRun advance, no one-shot
// retirement. Agent jobs never key on the script and are not
// graded.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-script-shape-"));
}

const past = new Date(Date.now() - 2 * 3600 * 1000).toISOString();

function job(over: Record<string, unknown> = {}): HeartbeatJob {
  return {
    id: "j1", name: "job-one", minutes: 30, profile: "trading",
    prompt: "", channelId: null, enabled: true, lastRun: past,
    mode: "script", script: "sam-backups", ...over,
  } as HeartbeatJob;
}

function misshapen(value: unknown): HeartbeatJob {
  return value as unknown as HeartbeatJob;
}

/** Rewrite one stored job's JSON through raw SQL, the shape a
 *  hand edit / migration / corrupt row leaves. */
function rewriteJob(root: string, id: string, mutate: (job: Record<string, unknown>) => void): void {
  const db = openDatabase(join(root, ".sam", "heartbeat-jobs.db"));
  try {
    const row = db.prepare("SELECT data FROM heartbeat_jobs WHERE id = ?").get(id) as { data: string };
    const stored = JSON.parse(row.data) as Record<string, unknown>;
    mutate(stored);
    db.prepare("UPDATE heartbeat_jobs SET data = ? WHERE id = ?").run(JSON.stringify(stored), id);
  } finally { db.close(); }
}

test("heartbeat-job-script-shape: the grade dies named on every non-string script shape", () => {
  for (const bad of [42, null, true, { name: "sam-backups" }, ["sam-backups"]]) {
    assert.throws(() => assertHeartbeatJobScript(job({ script: bad })), /Heartbeat job script is not a string/);
  }
  const absent = job();
  delete (absent as unknown as Record<string, unknown>).script;
  assert.throws(() => assertHeartbeatJobScript(misshapen(absent)), /Heartbeat job script is not a string/);
});

test("heartbeat-job-script-shape: a string script passes the grade, empty included", () => {
  assert.doesNotThrow(() => assertHeartbeatJobScript(job({ script: "sam-backups" })));
  // The grade is a shape grade only: whether the name is on
  // the allowlist is scriptArgv's standing refusal, not this
  // seam's ruling.
  assert.doesNotThrow(() => assertHeartbeatJobScript(job({ script: "" })));
  assert.doesNotThrow(() => assertHeartbeatJobScript(job({ script: "sam-nope" })));
});

test("heartbeat-job-script-shape: the tick fails only the misshapen job, the good script job behind it still runs", async () => {
  const root = scratch();
  try {
    const bad = addScheduledJob(root, { name: "bad-script", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, bad.id, (stored) => { stored.script = 42; stored.lastRun = past; });
    const good = addScheduledJob(root, { name: "good-script", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    updateHeartbeatJob(root, good.id, { lastRun: past });
    const ranScripts: unknown[] = [];
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { throw Error("a script job must not reach runTurn"); },
      runScript: async (name: string) => { ranScripts.push(name); return { stdout: "", code: 0 }; },
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(!result.stageFailures.includes("jobs"));
    assert.ok(result.unchanged.includes("good-script"));
    assert.ok(result.failed.includes("bad-script"));
    assert.ok(!result.ran.includes("bad-script"));
    // The misshapen job never reached the runner: the runner
    // saw only the good job's script name, as a string.
    assert.deepEqual(ranScripts, ["sam-backups"]);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-script' failed: Heartbeat job script is not a string/);
    // The stored value never enters the refusal.
    assert.doesNotMatch(failed[0].summary, /Unknown script|42/);
    // The misshapen job did not run: its lastRun never advanced.
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.id === bad.id)?.lastRun, past);
    assert.notEqual(after.find((j) => j.id === good.id)?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-script-shape: a misshapen one-shot is neither fired nor retired", async () => {
  const root = scratch();
  try {
    const onceAt = new Date(Date.now() - 3600 * 1000).toISOString();
    const bad = addScheduledJob(root, { name: "bad-once", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, bad.id, (stored) => { stored.script = null; stored.onceAt = onceAt; stored.lastRun = null; });
    const ranScripts: unknown[] = [];
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { throw Error("a script job must not reach runTurn"); },
      runScript: async (name: string) => { ranScripts.push(name); return { stdout: "", code: 0 }; },
    };
    const result = await runHeartbeat(root, deps);
    assert.deepEqual(ranScripts, []);
    assert.ok(result.failed.includes("bad-once"));
    // The job is still in the store with lastRun untouched: the
    // next tick complains again until the row is fixed.
    const after = heartbeatJobs(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].lastRun, null);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat job script is not a string/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-script-shape: an agent job never keys on the script, so its stored script is not graded", async () => {
  const root = scratch();
  try {
    const agent = addHeartbeatJob(root, "agent-job", 30, "trading", "Check the stack");
    rewriteJob(root, agent.id, (stored) => { stored.script = 42; stored.lastRun = past; });
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => "All quiet.",
      runScript: async () => { throw Error("an agent job must not reach runScript"); },
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(result.ran.includes("agent-job"));
    assert.ok(!result.failed.includes("agent-job"));
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
