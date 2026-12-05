import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  addHeartbeatJob, findHeartbeatJob, heartbeatJobBlocker, heartbeatJobs,
  normalizeHeartbeatJobName, removeHeartbeatJob,
} from "./heartbeat.js";

// Heartbeat-job name shape grading (gap found 2026-12-04,
// hourly run 19:04 EST, proven in this run's research):
// heartbeatJobBlocker folds stored job names through
// normalizeHeartbeatJobName, and that fold threw raw
// "(value ?? \"\").toLowerCase is not a function" on a
// stored name carried as a number, so ANY refusal - an
// unknown name, a folded good name, a numeric-looking
// name - died raw and the remove door could not remove
// even a well-formed job by folded name while the corrupt
// row sat anywhere in the store (exact-name and exact-id
// paths never touched the fold and kept working). The gate
// now grades the name it folds: normalizeHeartbeatJobName
// dies named on a non-string caller value, the fold filter
// skips non-string stored names (one can never fold-match
// a string target), and the registry listing renders a
// misshapen stored name through heartbeatJobFailureName -
// "(job name is not a string)" - so the door keeps working
// for every well-formed job and the bad row stays removable
// by exact id.

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-name-shape-"));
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

function freshCorrupt(): { root: string; goodId: string; badId: string } {
  const root = scratch();
  addHeartbeatJob(root, "stack watch", 30, "sam", "Watch the stack.");
  addHeartbeatJob(root, "morning-digest", 60, "sam", "Digest the morning.");
  const good = findHeartbeatJob(root, "stack watch");
  const bad = findHeartbeatJob(root, "morning-digest");
  rewriteJob(root, bad.id, (stored) => { stored.name = 42; });
  return { root, goodId: good.id, badId: bad.id };
}

test("heartbeat-job-name-shape: an unknown name refuses naming the registry with the misshapen row listed shape-only", () => {
  const { root, goodId, badId } = freshCorrupt();
  try {
    const blocker = heartbeatJobBlocker(root, "ghost")!;
    assert.equal(
      blocker,
      "Heartbeat job not found: \"ghost\". Heartbeat jobs: stack watch (" + goodId + "), (job name is not a string) (" + badId + ")",
    );
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.throws(() => findHeartbeatJob(root, "ghost"), (e: unknown) => e instanceof Error && e.message === blocker);
    assert.equal(heartbeatJobs(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-name-shape: a folded good name still corrects with a misshapen row in the store", () => {
  const { root, goodId } = freshCorrupt();
  try {
    const blocker = heartbeatJobBlocker(root, "Stack Watch")!;
    assert.equal(
      blocker,
      "Heartbeat job not found: \"Stack Watch\". Heartbeat jobs: stack watch (" + goodId + "), (job name is not a string) (" + heartbeatJobs(root).find((j) => j.id !== goodId)!.id + "). Did you mean \"stack watch\" (" + goodId + ")?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-name-shape: a numeric-looking name never fold-matches the misshapen row", () => {
  const { root } = freshCorrupt();
  try {
    const blocker = heartbeatJobBlocker(root, "42")!;
    assert.match(blocker, /^Heartbeat job not found: "42"\. Heartbeat jobs: /);
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.match(blocker, /\(job name is not a string\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-name-shape: the good job removes by exact name and the bad row removes by exact id", () => {
  const { root, goodId, badId } = freshCorrupt();
  try {
    // The remove door refuses a folded name (the correction, not a
    // removal) - the unwedging is that the refusal now names the
    // registry instead of dying raw on the corrupt row.
    assert.throws(
      () => findHeartbeatJob(root, "Stack Watch"),
      (e: unknown) => e instanceof Error && /Did you mean "stack watch"/.test(e.message),
    );
    assert.equal(removeHeartbeatJob(root, findHeartbeatJob(root, "stack watch").id), true);
    assert.deepEqual(heartbeatJobs(root).map((j) => j.id), [badId]);
    assert.equal(findHeartbeatJob(root, badId).id, badId);
    assert.equal(removeHeartbeatJob(root, badId), true);
    assert.deepEqual(heartbeatJobs(root), []);
    assert.equal(goodId.length > 0, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-name-shape: an exact good name reads no blocker and an exact corrupt id still finds", () => {
  const { root, badId } = freshCorrupt();
  try {
    assert.equal(heartbeatJobBlocker(root, "stack watch"), null);
    assert.equal(findHeartbeatJob(root, "stack watch").name, "stack watch");
    assert.equal(findHeartbeatJob(root, badId).id, badId);
    assert.equal(heartbeatJobBlocker(root, badId), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-job-name-shape: normalizeHeartbeatJobName dies named on a non-string value", () => {
  for (const bad of [42, null, undefined, {}, ["x"]]) {
    assert.throws(
      () => normalizeHeartbeatJobName(bad as unknown as string),
      /Heartbeat job name is not a string/,
    );
  }
  assert.equal(normalizeHeartbeatJobName("Stack_Watch"), "stackwatch");
  assert.equal(normalizeHeartbeatJobName(""), "");
});

test("heartbeat-job-name-shape: an object-named stored row lists shape-only and folds nothing", () => {
  const root = scratch();
  try {
    addHeartbeatJob(root, "stack watch", 30, "sam", "Watch the stack.");
    addHeartbeatJob(root, "morning-digest", 60, "sam", "Digest the morning.");
    const bad = findHeartbeatJob(root, "morning-digest");
    rewriteJob(root, bad.id, (stored) => { stored.name = { folded: "morning-digest" }; });
    // "Morning_Digest" folds to "morningdigest", which matches nothing
    // (the object row is skipped, never folded) - so no correction,
    // and the good job still corrects on its own folded name.
    const blocker = heartbeatJobBlocker(root, "Morning_Digest")!;
    assert.match(blocker, /\(job name is not a string\)/);
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.match(heartbeatJobBlocker(root, "STACK_WATCH")!, /Did you mean "stack watch"/);
    assert.equal(findHeartbeatJob(root, "stack watch").name, "stack watch");
    assert.equal(findHeartbeatJob(root, bad.id).id, bad.id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
