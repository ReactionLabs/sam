import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { openDatabase } from "./sqlite.js";
import { pendingDeliveries, readDeliveries } from "./delivery-outbox.js";
import {
  addHeartbeatJob, addScheduledJob, assertHeartbeatJobChannelId, heartbeatJobs,
  runHeartbeat, updateHeartbeatJob, type HeartbeatJob,
} from "./heartbeat.js";

// Execution-seam shape grading (gap found 2026-12-05, hourly
// run 02:04 EST, proven in that run's research): heartbeatJobs
// casts each stored row's JSON straight to HeartbeatJob and
// the tick consumed job.channelId ungraded at the delivery
// leg (if(job.channelId) rides every non-string truthy value
// through), so a stored channelId carried as a non-string
// reached the channel send raw - the job ran a full turn,
// read changed, advanced lastRun, deliverToChannel threw
// "Delivery channel not found: 42" with the stored value
// echoed into the ledger, the failure dressed as an ordinary
// delivery-failed, and the durable outbox kept a poisoned
// pending record redelivered and failed every tick until
// the attempt cap. The tick now grades the channelId for
// every due job right after the due check, before either
// path executes, and isolates a grade failure exactly like
// a due-check grade failure: one heartbeat-failed line
// naming the field, no run, no lastRun advance, no one-shot
// retirement, no outbox record.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-channel-shape-"));
}

const past = new Date(Date.now() - 2 * 3600 * 1000).toISOString();

function job(over: Record<string, unknown> = {}): HeartbeatJob {
  return {
    id: "j1", name: "job-one", minutes: 30, profile: "trading",
    prompt: "Check the stack", channelId: null, enabled: true, lastRun: past,
    ...over,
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

test("heartbeat-job-channel-shape: the grade dies named on every non-string non-null channelId shape", () => {
  for (const bad of [42, true, false, 0, { id: "chan" }, ["chan"]]) {
    assert.throws(() => assertHeartbeatJobChannelId(job({ channelId: bad })), /Heartbeat job channelId is not a string or null/);
  }
});

test("heartbeat-job-channel-shape: a string or null channelId passes the grade, empty and absent included", () => {
  assert.doesNotThrow(() => assertHeartbeatJobChannelId(job({ channelId: "chan-1" })));
  assert.doesNotThrow(() => assertHeartbeatJobChannelId(job({ channelId: null })));
  // The grade is a shape grade only: an empty string keeps
  // its standing channel-less read, and whether a named
  // channel exists is deliverToChannel's standing refusal,
  // not this seam's ruling.
  assert.doesNotThrow(() => assertHeartbeatJobChannelId(job({ channelId: "" })));
  assert.doesNotThrow(() => assertHeartbeatJobChannelId(job({ channelId: "no-such-channel" })));
  const absent = job();
  delete (absent as unknown as Record<string, unknown>).channelId;
  assert.doesNotThrow(() => assertHeartbeatJobChannelId(misshapen(absent)));
});

test("heartbeat-job-channel-shape: the tick fails only the misshapen job, the good job behind it still runs and delivers", async () => {
  const root = scratch();
  try {
    const bad = addHeartbeatJob(root, "bad-channel", 30, "trading", "Check the stack", "some-channel");
    rewriteJob(root, bad.id, (stored) => { stored.channelId = 42; stored.lastRun = past; });
    const good = addHeartbeatJob(root, "good-channel", 30, "trading", "Check the stack", "chan-1");
    updateHeartbeatJob(root, good.id, { lastRun: past });
    const turns: string[] = [];
    const delivered: unknown[] = [];
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async (_chatId: string, content: string) => { turns.push(content); return "a brand new changed reply"; },
      deliver: async (channelId: string) => { delivered.push(channelId); },
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(!result.stageFailures.includes("jobs"));
    assert.ok(result.failed.includes("bad-channel"));
    assert.ok(!result.ran.includes("bad-channel"));
    assert.ok(result.changed.includes("good-channel"));
    // The misshapen job never ran a turn: only the good
    // job's prompt reached runTurn, and only the good job's
    // string channelId reached deliver.
    assert.equal(turns.length, 1);
    assert.deepEqual(delivered, ["chan-1"]);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-channel' failed: Heartbeat job channelId is not a string or null/);
    // The stored value never enters the refusal.
    assert.doesNotMatch(failed[0].summary, /42/);
    // No outbox record was queued for the misshapen job:
    // the only record is the good job's, delivered.
    const outbox = readDeliveries(root);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].jobName, "good-channel");
    assert.equal(outbox[0].status, "delivered");
    assert.equal(pendingDeliveries(root).length, 0);
    // The misshapen job did not run: its lastRun never advanced.
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.id === bad.id)?.lastRun, past);
    assert.notEqual(after.find((j) => j.id === good.id)?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-channel-shape: a misshapen script job is graded before the runner too", async () => {
  const root = scratch();
  try {
    const bad = addScheduledJob(root, { name: "bad-script-channel", profile: "trading", schedule: "every 30 minutes", script: "sam-backups", channelId: "chan-1" });
    rewriteJob(root, bad.id, (stored) => { stored.channelId = { id: "chan-1" }; stored.lastRun = past; });
    const ranScripts: unknown[] = [];
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { throw Error("a script job must not reach runTurn"); },
      runScript: async (name: string) => { ranScripts.push(name); return { stdout: "news", code: 0 }; },
    };
    const result = await runHeartbeat(root, deps);
    assert.deepEqual(ranScripts, []);
    assert.ok(result.failed.includes("bad-script-channel"));
    assert.ok(!result.ran.includes("bad-script-channel"));
    assert.equal(readDeliveries(root).length, 0);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat job channelId is not a string or null/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-channel-shape: a misshapen one-shot is neither fired nor retired", async () => {
  const root = scratch();
  try {
    const onceAt = new Date(Date.now() - 3600 * 1000).toISOString();
    const bad = addHeartbeatJob(root, "bad-once", 30, "trading", "Check the stack", "some-channel");
    rewriteJob(root, bad.id, (stored) => { stored.channelId = true; stored.onceAt = onceAt; stored.lastRun = null; });
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { throw Error("a misshapen one-shot must not reach runTurn"); },
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(result.failed.includes("bad-once"));
    // The job is still in the store with lastRun untouched: the
    // next tick complains again until the row is fixed.
    const after = heartbeatJobs(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].lastRun, null);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat job channelId is not a string or null/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
