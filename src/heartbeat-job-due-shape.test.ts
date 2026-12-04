import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { openDatabase } from "./sqlite.js";
import {
  addHeartbeatJob, heartbeatJobs, heartbeatJobFailureActor, heartbeatJobFailureName,
  jobDue, jobNextRun, runHeartbeat, updateHeartbeatJob, type HeartbeatJob,
} from "./heartbeat.js";

// Due-computation shape grading (gap found 2026-12-04, hourly
// run 18:04 EST, proven in this run's research): the tick keys
// its due decision on stored job fields with no grade, so a hand
// edit, migration, or corrupt row folded silently - enabled as
// the string "false" is truthy so a disabled job ran, minutes
// "abc" read an Invalid Date so the job never ran, minutes null
// read a 0 interval so the job ran every tick, lastRun 42 parsed
// as the year 2042, cron 42 threw raw out of parseCron, onceAt
// 42 read as 1970 so a one-shot fired at once - and the CLI next
// door died raw on the Invalid Date. The fields the due
// computation keys on now die named, and the tick fails only the
// misshapen job instead of wedging the jobs stage.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-due-shape-"));
}

const past = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
const recent = new Date(Date.now() - 10 * 60 * 1000).toISOString();
const future = new Date(Date.now() + 2 * 3600 * 1000).toISOString();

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

test("heartbeat-job-due-shape: enabled dies named unless a boolean, absent/null keep the standing not-due read", () => {
  assert.throws(() => jobDue(job({ enabled: "false" })), /Heartbeat job enabled is not a boolean/);
  assert.throws(() => jobDue(job({ enabled: 1 })), /Heartbeat job enabled is not a boolean/);
  assert.throws(() => jobDue(job({ enabled: 0 })), /Heartbeat job enabled is not a boolean/);
  assert.equal(jobDue(job({ enabled: null })), false);
  const absent = job();
  delete (absent as unknown as Record<string, unknown>).enabled;
  assert.equal(jobDue(misshapen(absent)), false);
  assert.equal(jobDue(job({ enabled: false })), false);
  assert.equal(jobDue(job({ enabled: true })), true);
});

test("heartbeat-job-due-shape: minutes dies named unless a finite non-negative number, on the interval path only", () => {
  for (const bad of ["abc", null, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => jobNextRun(job({ minutes: bad })), /Heartbeat job minutes is not a non-negative number/);
    assert.throws(() => jobDue(job({ minutes: bad })), /Heartbeat job minutes is not a non-negative number/);
  }
  const absent = job();
  delete (absent as unknown as Record<string, unknown>).minutes;
  assert.throws(() => jobNextRun(misshapen(absent)), /Heartbeat job minutes is not a non-negative number/);
  // 0 is a finite non-negative number: the standing read is next = lastRun.
  assert.equal(jobNextRun(job({ minutes: 0 }))?.toISOString(), past);
  // A cron job never keys on minutes, so a misshapen minutes there is not graded.
  assert.ok(jobNextRun(job({ cron: "0 * * * *", minutes: "abc", lastRun: null })) instanceof Date);
  // A one-shot job never keys on minutes either.
  assert.equal(jobNextRun(job({ onceAt: future, minutes: "abc", lastRun: null }))?.toISOString(), future);
  // Good interval controls: last run 10 minutes ago, 30-minute interval, not yet due.
  assert.equal(jobDue(job({ lastRun: recent })), false);
  assert.ok((jobNextRun(job({ lastRun: recent })) as Date).getTime() > Date.now());
});

test("heartbeat-job-due-shape: lastRun dies named unless a string parsing to a valid date", () => {
  for (const bad of [42, "not a date", ""]) {
    assert.throws(() => jobNextRun(job({ lastRun: bad })), /Heartbeat job lastRun is not a valid date/);
    assert.throws(() => jobDue(job({ lastRun: bad })), /Heartbeat job lastRun is not a valid date/);
  }
  // Null lastRun keeps the standing never-run read: due now.
  assert.equal(jobDue(job({ lastRun: null })), true);
  assert.ok(jobNextRun(job({ lastRun: null })) instanceof Date);
});

test("heartbeat-job-due-shape: onceAt dies named unless a string parsing to a valid date", () => {
  assert.throws(() => jobNextRun(job({ onceAt: 42, lastRun: null })), /Heartbeat job onceAt is not a valid date/);
  assert.throws(() => jobNextRun(job({ onceAt: "not a date", lastRun: null })), /Heartbeat job onceAt is not a valid date/);
  assert.equal(jobNextRun(job({ onceAt: future, lastRun: null }))?.toISOString(), future);
  assert.equal(jobDue(job({ onceAt: past, lastRun: null })), true);
  // A one-shot that already ran never fires again.
  assert.equal(jobNextRun(job({ onceAt: past, lastRun: past })), null);
  // An empty onceAt keeps the standing falsy read: not a one-shot.
  assert.ok(jobNextRun(job({ onceAt: "", lastRun: null })) instanceof Date);
});

test("heartbeat-job-due-shape: cron and timezone die named unless strings, createdAt unless a valid date", () => {
  assert.throws(() => jobNextRun(job({ cron: 42, lastRun: null })), /Heartbeat job cron is not a string/);
  assert.throws(() => jobNextRun(job({ cron: "0 * * * *", timezone: 42, lastRun: null })), /Heartbeat job timezone is not a string/);
  assert.throws(() => jobNextRun(job({ cron: "0 * * * *", createdAt: 42, lastRun: null })), /Heartbeat job createdAt is not a valid date/);
  assert.throws(() => jobNextRun(job({ cron: "0 * * * *", createdAt: "not a date", lastRun: null })), /Heartbeat job createdAt is not a valid date/);
  assert.ok(jobNextRun(job({ cron: "0 * * * *", timezone: "America/New_York", lastRun: null })) instanceof Date);
  assert.ok(jobNextRun(job({ cron: "0 * * * *", createdAt: past, lastRun: null })) instanceof Date);
  // An empty cron keeps the standing falsy read: an interval job.
  assert.equal(jobDue(job({ cron: "", lastRun: null })), true);
});

test("heartbeat-job-due-shape: a non-object job dies named, never folds to never-due", () => {
  for (const bad of [null, "foo", 42]) {
    assert.throws(() => jobNextRun(misshapen(bad)), /Heartbeat job is not an object/);
    assert.throws(() => jobDue(misshapen(bad)), /Heartbeat job is not an object/);
  }
});

test("heartbeat-job-due-shape: the failure name and actor degrade instead of dying on a misshapen job", () => {
  assert.equal(heartbeatJobFailureName({ name: "good-job" }), "good-job");
  assert.equal(heartbeatJobFailureName({ name: 42 }), "(job name is not a string)");
  assert.equal(heartbeatJobFailureName(null), "(job name is not a string)");
  assert.equal(heartbeatJobFailureActor({ profile: "trading" }), "trading");
  assert.equal(heartbeatJobFailureActor({ profile: 42 }), "sam");
  assert.equal(heartbeatJobFailureActor({}), "sam");
  assert.equal(heartbeatJobFailureActor(null), "sam");
});

test("heartbeat-job-due-shape: the tick fails only the misshapen job, the good due job behind it still runs", async () => {
  const root = scratch();
  try {
    const bad = addHeartbeatJob(root, "bad-cron", 30, "trading", "Bad job");
    rewriteJob(root, bad.id, (stored) => { stored.cron = 42; stored.lastRun = null; stored.minutes = 0; });
    const good = addHeartbeatJob(root, "good-job", 30, "trading", "Good job");
    updateHeartbeatJob(root, good.id, { lastRun: past });
    const turns: string[] = [];
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async (_id: string, content: string) => { turns.push(content); return "All quiet."; },
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(!result.stageFailures.includes("jobs"));
    assert.ok(result.ran.includes("good-job"));
    assert.ok(result.failed.includes("bad-cron"));
    assert.deepEqual(turns, ["Good job"]);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-cron' failed: Heartbeat job cron is not a string/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "tick-failed" }).length, 0);
    // The misshapen job did not run: its lastRun never advanced and it was not retired.
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.id === bad.id)?.lastRun, null);
    assert.notEqual(after.find((j) => j.id === good.id)?.lastRun, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
