import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { openDatabase } from "./sqlite.js";
import {
  addHeartbeatJob, addScheduledJob, assertHeartbeatJobProfile, heartbeatJobs,
  runHeartbeat, updateHeartbeatJob, type HeartbeatJob,
} from "./heartbeat.js";

// Profile shape grading (gap found 2026-12-06, hourly run
// 09:04 EST): heartbeatJobs casts each stored row's JSON
// straight to HeartbeatJob and the tick rode job.profile
// raw into ensureChat, every ledger line's actor, and the
// delivery leg, so a stored profile carried as 42, "SAM",
// "Trading", or null read back raw, the job ran as an
// ordinary changed job, ensureChat received the raw value,
// and the heartbeat ledger line carried the raw actor
// (scratch proof against the built dist: all four shapes
// ran and ledgered under the phantom; the clean "trading"
// control ran under its own profile). The writers grade
// the shape by construction (validJobProfile on both add
// paths). The tick now grades the profile for every due
// job after the mode grade and before the routing
// comparison, isolated exactly like a mode grade failure:
// one heartbeat-failed line naming the field, no lastRun
// advance, no one-shot retirement, no turn spent, no
// script run. Profile is a required field on every job,
// so an absent or null profile is misshapen, not a
// standing read.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-profile-shape-"));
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

test("heartbeat-job-profile-shape: the grade dies named on every profile outside the writers' shape", () => {
  for (const bad of [42, true, { profile: "trading" }, ["trading"], null, "", "SAM", "Trading", "a b", "-abc", "a/b", "trading!"]) {
    assert.throws(() => assertHeartbeatJobProfile(job({ profile: bad })), /Heartbeat job profile is not a valid heartbeat job profile/);
  }
  // Profile is required on every job: an absent profile is
  // misshapen too, not a standing read.
  const absent = job();
  delete (absent as unknown as Record<string, unknown>).profile;
  assert.throws(() => assertHeartbeatJobProfile(misshapen(absent)), /Heartbeat job profile is not a valid heartbeat job profile/);
});

test("heartbeat-job-profile-shape: the writers' own profile shapes pass the grade", () => {
  for (const good of ["sam", "trading", "a", "dip-2.x_y", "a".repeat(64)]) {
    assert.doesNotThrow(() => assertHeartbeatJobProfile(job({ profile: good })));
  }
});

test("heartbeat-job-profile-shape: the tick fails only the misshapen job, the good due job behind it still runs under its own profile", async () => {
  const root = scratch();
  try {
    const bad = addHeartbeatJob(root, "bad-profile", 30, "trading", "Bad job");
    rewriteJob(root, bad.id, (stored) => { stored.profile = 42; stored.lastRun = past; });
    const good = addHeartbeatJob(root, "good-job", 30, "trading", "Good job");
    updateHeartbeatJob(root, good.id, { lastRun: past });
    const seenProfiles: unknown[] = [];
    const turns: string[] = [];
    const deps = {
      ensureChat: async (_title: string, profile: string) => { seenProfiles.push(profile); return "hb-chat"; },
      runTurn: async (_id: string, content: string) => { turns.push(content); return "All quiet."; },
      runScript: async () => ({ stdout: "", code: 0 }),
    };
    const result = await runHeartbeat(root, deps);
    assert.ok(!result.stageFailures.includes("jobs"));
    assert.ok(result.ran.includes("good-job"));
    assert.ok(result.failed.includes("bad-profile"));
    assert.ok(!result.ran.includes("bad-profile"));
    // The misshapen job never reached a chat: ensureChat saw
    // only the good job's real profile, and no turn ran on
    // the bad job's prompt.
    assert.deepEqual(seenProfiles, ["trading"]);
    assert.deepEqual(turns, ["Good job"]);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-profile' failed: Heartbeat job profile is not a valid heartbeat job profile/);
    // The failure line's actor is the standing fallback, never
    // the misshapen stored value.
    assert.equal(failed[0].actor, "sam");
    // No turn-failed line is manufactured for a turn that never happened.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "turn-failed" }).length, 0);
    // The misshapen job did not run: its lastRun never advanced.
    const after = heartbeatJobs(root);
    assert.equal(after.find((j) => j.id === bad.id)?.lastRun, past);
    assert.notEqual(after.find((j) => j.id === good.id)?.lastRun, past);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-profile-shape: a misshapen one-shot job is neither fired nor retired", async () => {
  const root = scratch();
  try {
    const onceAt = new Date(Date.now() - 3600 * 1000).toISOString();
    const bad = addHeartbeatJob(root, "bad-once", 30, "trading", "Bad once job");
    rewriteJob(root, bad.id, (stored) => { stored.profile = "SAM"; stored.onceAt = onceAt; stored.lastRun = null; });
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
    assert.match(failed[0].summary, /Heartbeat job profile is not a valid heartbeat job profile/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-profile-shape: the grade is job-level - a folded profile on a script job dies named before its script runs, an exact-profile script job still runs", async () => {
  const root = scratch();
  try {
    const bad = addScheduledJob(root, { name: "bad-script", profile: "trading", schedule: "every 30 minutes", script: "sam-backups" });
    rewriteJob(root, bad.id, (stored) => { stored.profile = "Trading"; stored.lastRun = past; });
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
    // The script path ledgers under the profile on every line,
    // so the folded script job reached neither path.
    assert.equal(turns, 0);
    assert.equal(scripts, 1);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "heartbeat-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /Heartbeat 'bad-script' failed: Heartbeat job profile is not a valid heartbeat job profile/);
    // A folded STRING profile is still a usable actor string for
    // the failure line itself (heartbeatJobFailureActor's standing
    // best-effort shape); the grade refuses to RUN under it.
    assert.equal(failed[0].actor, "Trading");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
