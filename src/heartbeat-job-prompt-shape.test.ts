import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { openDatabase } from "./sqlite.js";
import {
  addHeartbeatJob, addScheduledJob, assertHeartbeatJobPrompt, heartbeatJobs,
  runHeartbeat, updateHeartbeatJob, type HeartbeatJob,
} from "./heartbeat.js";

// Execution-seam shape grading (gap found 2026-12-04, hourly
// run 00:04 EST, filed at the 2026-12-05 00:04 EST run, proven
// in that run's research): heartbeatJobs casts each stored
// row's JSON straight to HeartbeatJob and the tick's agent
// path handed job.prompt to runTurn with no grade, so a stored
// prompt carried as a non-string died raw inside the turn on
// relayCommandPrompt's content.trim() - a turn-failed line AND
// a heartbeat-failed line carrying the raw TypeError, neither
// naming the prompt field, and the agent-path catch advanced
// lastRun so the corrupt row refired every interval dressed as
// a generic turn failure. The agent path now grades the prompt
// before the turn and isolates a grade failure exactly like a
// due-check grade failure: one heartbeat-failed line naming
// the field, no lastRun advance, no one-shot retirement, no
// turn-failed line for a turn that never happened. Script jobs
// never key on the prompt and are not graded.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-prompt-shape-"));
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

test("heartbeat-job-prompt-shape: the grade dies named on every non-string prompt shape", () => {
  for (const bad of [42, null, true, { text: "check" }, ["check"]]) {
    assert.throws(() => assertHeartbeatJobPrompt(job({ prompt: bad })), /Heartbeat job prompt is not a string/);
  }
  const absent = job();
  delete (absent as unknown as Record<string, unknown>).prompt;
  assert.throws(() => assertHeartbeatJobPrompt(misshapen(absent)), /Heartbeat job prompt is not a string/);
});

test("heartbeat-job-prompt-shape: a string prompt passes the grade, empty included", () => {
  assert.doesNotThrow(() => assertHeartbeatJobPrompt(job({ prompt: "check the stack" })));
  // The grade is a shape grade only: emptiness is the creation
  // doors' standing validation, not this seam's ruling.
  assert.doesNotThrow(() => assertHeartbeatJobPrompt(job({ prompt: "" })));
});

test("heartbeat-job-prompt-shape: the tick fails only the misshapen job, the good due job behind it still runs", async () => {
  const root = scratch();
  try {
    const bad = addHeartbeatJob(root, "bad-prompt", 30, "trading", "Bad job");
    rewriteJob(root, bad.id, (stored) => { stored.prompt = 42; stored.lastRun = past; });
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
    assert.ok(result.failed.includes("bad-prompt"));
    assert.ok(!result.ran.includes("bad-prompt"));
    // The misshapen job's turn never happened: runTurn saw only the good prompt.
    assert.deepEqual(turns, ["Good job"]);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-prompt' failed: Heartbeat job prompt is not a string/);
    // No turn-failed line is manufactured for a turn that never happened.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "turn-failed" }).length, 0);
    // The misshapen job did not run: its lastRun never advanced.
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.id === bad.id)?.lastRun, past);
    assert.notEqual(after.find((j) => j.id === good.id)?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-prompt-shape: a misshapen one-shot is neither fired nor retired", async () => {
  const root = scratch();
  try {
    const onceAt = new Date(Date.now() - 3600 * 1000).toISOString();
    const bad = addHeartbeatJob(root, "bad-once", 30, "trading", "Bad once");
    rewriteJob(root, bad.id, (stored) => { stored.prompt = null; stored.onceAt = onceAt; stored.lastRun = null; });
    const turns: string[] = [];
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async (_id: string, content: string) => { turns.push(content); return "All quiet."; },
    };
    const result = await runHeartbeat(root, deps);
    assert.deepEqual(turns, []);
    assert.ok(result.failed.includes("bad-once"));
    // The job is still in the store with lastRun untouched: the
    // next tick complains again until the row is fixed.
    const after = heartbeatJobs(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].lastRun, null);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat job prompt is not a string/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-prompt-shape: a script job never keys on the prompt, so its stored prompt is not graded", async () => {
  const root = scratch();
  try {
    const scriptJob = addScheduledJob(root, { name: "scripted", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, scriptJob.id, (stored) => { stored.prompt = 42; stored.lastRun = past; });
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { throw Error("a script job must not reach runTurn"); },
      runScript: async () => ({ stdout: "", code: 0 }),
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(result.unchanged.includes("scripted"));
    assert.ok(!result.failed.includes("scripted"));
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
