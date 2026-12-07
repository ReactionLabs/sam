import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { openDatabase } from "./sqlite.js";
import {
  addHeartbeatJob, addScheduledJob, assertHeartbeatJobName, heartbeatJobs,
  runHeartbeat, updateHeartbeatJob, type HeartbeatJob,
} from "./heartbeat.js";

// Name shape grading (gap found 2026-12-06, hourly run
// 10:04 EST): heartbeatJobs casts each stored row's JSON
// straight to HeartbeatJob and the tick rode job.name
// raw into the chat title, the tick result lists, every
// heartbeat log line, every activity summary, one-shot
// retirement, and the outbox record's jobName, so a
// stored name carried as 42, "Bad Name!", null, or an
// object read back raw, the job ran as an ordinary
// changed job, the log lines carried the raw value, and
// the chat title coerced it ("Heartbeat · [object
// Object]") (scratch proof against the built dist: all
// four shapes ran and filed under the phantom; the
// clean control ran under its own name). The writers
// grade the shape by construction (validJobName on both
// add paths), and the failure / registry surfaces
// already treat a non-string name as unusable
// (heartbeatJobFailureName, the heartbeatJobBlocker
// fold). The tick now grades the name for every due job
// after the profile grade and before the routing
// comparison, isolated exactly like a profile grade
// failure: one heartbeat-failed line naming the field,
// no lastRun advance, no one-shot retirement, no turn
// spent, no script run. Name is a required field on
// every job, so an absent or null name is misshapen,
// not a standing read.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-name-grade-"));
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

test("heartbeat-job-name-grade: the grade dies named on every name outside the writers' shape", () => {
  for (const bad of [42, true, { name: "job-one" }, ["job-one"], null, "", "Bad Name!", "a/b", "job!", "a".repeat(81), "job\tname"]) {
    assert.throws(() => assertHeartbeatJobName(job({ name: bad })), /Heartbeat job name is not a valid heartbeat job name/);
  }
  // Name is required on every job: an absent name is
  // misshapen too, not a standing read.
  const absent = job();
  delete (absent as unknown as Record<string, unknown>).name;
  assert.throws(() => assertHeartbeatJobName(misshapen(absent)), /Heartbeat job name is not a valid heartbeat job name/);
});

test("heartbeat-job-name-grade: the writers' own name shapes pass the grade", () => {
  for (const good of ["stack watch", "morning-digest", "job-one", "A Job_1", "a", "a".repeat(80)]) {
    assert.doesNotThrow(() => assertHeartbeatJobName(job({ name: good })));
  }
});

test("heartbeat-job-name-grade: the tick fails only the misshapen job, the good due job behind it still runs under its own name", async () => {
  const root = scratch();
  try {
    const bad = addHeartbeatJob(root, "bad-name", 30, "trading", "Bad job");
    rewriteJob(root, bad.id, (stored) => { stored.name = 42; stored.lastRun = past; });
    const good = addHeartbeatJob(root, "good-job", 30, "trading", "Good job");
    updateHeartbeatJob(root, good.id, { lastRun: past });
    const seenTitles: string[] = [];
    const turns: string[] = [];
    const deps = {
      ensureChat: async (title: string) => { seenTitles.push(title); return "hb-chat"; },
      runTurn: async (_id: string, content: string) => { turns.push(content); return "All quiet."; },
      runScript: async () => ({ stdout: "", code: 0 }),
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(!result.stageFailures.includes("jobs"));
    assert.ok(result.ran.includes("good-job"));
    // The failure is filed under the standing shape-only
    // fallback name, never the misshapen stored value.
    assert.ok(result.failed.includes("(job name is not a string)"));
    assert.ok(!result.ran.includes("(job name is not a string)"));
    // The misshapen job never reached a chat: the only
    // title built carries the good job's real name, and
    // no turn ran on the bad job's prompt.
    assert.deepEqual(seenTitles, ["Heartbeat · good-job"]);
    assert.deepEqual(turns, ["Good job"]);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat '\(job name is not a string\)' failed: Heartbeat job name is not a valid heartbeat job name/);
    assert.equal(failed[0].actor, "trading");
    // No turn-failed line is manufactured for a turn that never happened.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "turn-failed" }).length, 0);
    // The misshapen job did not run: its lastRun never advanced.
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.id === bad.id)?.lastRun, past);
    assert.notEqual(after.find((j) => j.id === good.id)?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-name-grade: a misshapen one-shot job is neither fired nor retired", async () => {
  const root = scratch();
  try {
    const onceAt = new Date(Date.now() - 3600 * 1000).toISOString();
    const bad = addHeartbeatJob(root, "bad-once", 30, "trading", "Bad once job");
    rewriteJob(root, bad.id, (stored) => { stored.name = null; stored.onceAt = onceAt; stored.lastRun = null; });
    let turns = 0;
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { turns++; return "All quiet."; },
      runScript: async () => ({ stdout: "", code: 0 }),
    };
    const result = await runHeartbeat(root, deps);
    assert.equal(turns, 0);
    assert.ok(result.failed.includes("(job name is not a string)"));
    // The job is still in the store with lastRun untouched: the
    // next tick complains again until the row is fixed.
    const after = heartbeatJobs(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].lastRun, null);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat job name is not a valid heartbeat job name/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-name-grade: the grade is job-level - an off-shape name on a script job dies named before its script runs, an exact-name script job still runs", async () => {
  const root = scratch();
  try {
    const bad = addScheduledJob(root, { name: "bad-script", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, bad.id, (stored) => { stored.name = "Bad Name!"; stored.lastRun = past; });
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
    // An off-shape STRING name is still a usable string for
    // the failure line itself; the grade refuses to RUN
    // under it.
    assert.ok(result.failed.includes("Bad Name!"));
    assert.ok(result.unchanged.includes("scripted"));
    // The script path files every line under the name, so
    // the off-shape script job reached neither path.
    assert.equal(turns, 0);
    assert.equal(scripts, 1);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'Bad Name!' failed: Heartbeat job name is not a valid heartbeat job name/);
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.id === bad.id)?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
