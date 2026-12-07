import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { openDatabase } from "./sqlite.js";
import {
  addHeartbeatJob, addScheduledJob, assertHeartbeatJobMode, heartbeatJobs,
  runHeartbeat, updateHeartbeatJob, type HeartbeatJob,
} from "./heartbeat.js";

// Mode shape grading (gap found 2026-12-06, hourly run
// 08:04 EST): heartbeatJobs casts each stored row's JSON
// straight to HeartbeatJob and the tick routes on one
// exact comparison (isScript = job.mode === "script"),
// so a stored mode carried as "SCRIPT" or 42 read back
// raw and a script job - prompt "" by construction - ran
// as an agent turn on an empty prompt, advanced lastRun,
// and delivered as an ordinary job, with no line naming
// the mode field (scratch proof against the built dist:
// turns 1 / scripts 0 for both misshapen shapes, the
// clean control turns 0 / scripts 1). The tick now
// grades the mode for every due job after the channelId
// grade and before the routing comparison, isolated
// exactly like a due-check grade failure: one
// heartbeat-failed line naming the field, no lastRun
// advance, no one-shot retirement, no turn spent. An
// absent or null mode keeps its standing agent read
// (legacy jobs carry no mode by construction).
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-mode-shape-"));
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

test("heartbeat-job-mode-shape: the grade dies named on every mode outside the vocabulary", () => {
  for (const bad of ["SCRIPT", "Agent", "", 42, true, { mode: "script" }, ["script"]]) {
    assert.throws(() => assertHeartbeatJobMode(job({ mode: bad })), /Heartbeat job mode is not a known heartbeat job mode/);
  }
});

test("heartbeat-job-mode-shape: the exact modes and the standing absent/null reads pass the grade", () => {
  assert.doesNotThrow(() => assertHeartbeatJobMode(job({ mode: "script" })));
  assert.doesNotThrow(() => assertHeartbeatJobMode(job({ mode: "agent" })));
  // Legacy interval jobs carry no mode by construction, and a
  // null mode keeps the same standing agent read.
  assert.doesNotThrow(() => assertHeartbeatJobMode(job()));
  assert.doesNotThrow(() => assertHeartbeatJobMode(misshapen(job({ mode: null }))));
});

test("heartbeat-job-mode-shape: the tick fails only the misshapen script job, the good due job behind it still runs", async () => {
  const root = scratch();
  try {
    const bad = addScheduledJob(root, { name: "bad-mode", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, bad.id, (stored) => { stored.mode = "SCRIPT"; stored.lastRun = past; });
    const good = addHeartbeatJob(root, "good-job", 30, "trading", "Good job");
    updateHeartbeatJob(root, good.id, { lastRun: past });
    const turns: string[] = [];
    let scripts = 0;
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async (_id: string, content: string) => { turns.push(content); return "All quiet."; },
      runScript: async () => { scripts++; return { stdout: "", code: 0 }; },
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(!result.stageFailures.includes("jobs"));
    assert.ok(result.ran.includes("good-job"));
    assert.ok(result.failed.includes("bad-mode"));
    assert.ok(!result.ran.includes("bad-mode"));
    // The misshapen job reached neither path: no turn on its
    // empty prompt, and its script never ran.
    assert.deepEqual(turns, ["Good job"]);
    assert.equal(scripts, 0);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-mode' failed: Heartbeat job mode is not a known heartbeat job mode/);
    // No turn-failed line is manufactured for a turn that never happened.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "turn-failed" }).length, 0);
    // The misshapen job did not run: its lastRun never advanced.
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.id === bad.id)?.lastRun, past);
    assert.notEqual(after.find((j) => j.id === good.id)?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-mode-shape: a misshapen one-shot script job is neither fired nor retired", async () => {
  const root = scratch();
  try {
    const onceAt = new Date(Date.now() - 3600 * 1000).toISOString();
    const bad = addScheduledJob(root, { name: "bad-once", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, bad.id, (stored) => { stored.mode = 42; stored.onceAt = onceAt; stored.lastRun = null; });
    let turns = 0;
    let scripts = 0;
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async () => { turns++; return "All quiet."; },
      runScript: async () => { scripts++; return { stdout: "", code: 0 }; },
    };
    const result = await runHeartbeat(root, deps);
    assert.equal(turns, 0);
    assert.equal(scripts, 0);
    assert.ok(result.failed.includes("bad-once"));
    // The job is still in the store with lastRun untouched: the
    // next tick complains again until the row is fixed.
    const after = heartbeatJobs(root);
    assert.equal(after.length, 1);
    assert.equal(after[0].lastRun, null);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat job mode is not a known heartbeat job mode/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-mode-shape: the grade is job-level - a folded mode on an agent job dies named before its turn, an exact script mode still runs its script", async () => {
  const root = scratch();
  try {
    const bad = addHeartbeatJob(root, "bad-agent", 30, "trading", "Bad agent job");
    rewriteJob(root, bad.id, (stored) => { stored.mode = "AGENT"; stored.lastRun = past; });
    const scripted = addScheduledJob(root, { name: "scripted", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, scripted.id, (stored) => { stored.lastRun = past; });
    const turns: string[] = [];
    let scripts = 0;
    const deps = {
      ensureChat: async () => "hb-chat",
      runTurn: async (_id: string, content: string) => { turns.push(content); return "All quiet."; },
      runScript: async () => { scripts++; return { stdout: "", code: 0 }; },
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(result.failed.includes("bad-agent"));
    assert.ok(result.unchanged.includes("scripted"));
    assert.deepEqual(turns, []);
    assert.equal(scripts, 1);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-agent' failed: Heartbeat job mode is not a known heartbeat job mode/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
