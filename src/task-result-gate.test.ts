import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { MissionStore } from "./storage.js";
import { TaskScheduler } from "./tasks.js";
import { OfflineMissionRunner, findTaskForResult, taskResultBlocker } from "./offline-runner.js";
import { LocalEchoAdapter } from "./execution.js";

// The task gate for the task result door
// (refusal-class sweep, 2026-12-01): `sam task result
// <task-id>` rode OfflineMissionRunner.result with a raw
// id, so an unknown id, every folded form of a real task
// id, and a real task that simply has not run yet all
// printed {status: "NO_RESULT"} and exited 0,
// byte-identical, at the door the owner uses to read back
// one task's persisted verified offline evidence (scratch
// proof 2026-12-01: a phantom id, the upper-case
// hyphenless fold of a planted task, and the exact id of
// the unrun task all printed NO_RESULT exit 0). The CLI
// door now resolves the id FIRST through taskResultBlocker
// / findTaskForResult in offline-runner.ts (the task
// registry's ONE source for this door) and rides only the
// resolved canonical id into result; an exact id with no
// persisted result still reads NO_RESULT past the gate,
// now a true statement about a real task.
// OfflineMissionRunner.result keeps its undefined contract
// for internal callers (runOne rides it for its own
// just-completed lease). Writer-set grading: every task
// was created by TaskScheduler.add with a randomUUID id
// against a registry-validated mission, results are
// written only by runOne for a claimed task named by
// construction, and tasks are never deleted, so gating
// phantom ids out phantoms out no stored record; the
// unfiltered registry still shows every task.

interface Fresh {
  dir: string; path: string; pendingId: string; doneId: string;
  cleanup: () => void;
}

async function fresh(): Promise<Fresh> {
  const dir = mkdtempSync(join(tmpdir(), "sam-task-result-gate-"));
  const path = join(dir, "missions.db");
  const store = new MissionStore(path);
  const db = openDatabase(path);
  db.pragma("foreign_keys = ON");
  let pendingId = "";
  let doneId = "";
  try {
    const tasks = new TaskScheduler(db);
    const pendingMission = store.create("secret pending mission");
    pendingId = tasks.add(pendingMission.id, "secret pending objective").id;
    const doneMission = store.create("secret done mission");
    store.transition(doneMission.code, "PLANNING");
    store.transition(doneMission.code, "READY");
    doneId = tasks.add(doneMission.id, "secret done objective").id;
    store.transition(doneMission.code, "RUNNING");
    await new OfflineMissionRunner(db).runOne(doneMission.id, "local-worker", new LocalEchoAdapter());
  } finally { db.close(); store.close(); }
  return { dir, path, pendingId, doneId, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

function openRunner(path: string): { db: Database.Database; runner: OfflineMissionRunner } {
  const db = openDatabase(path);
  db.pragma("foreign_keys = ON");
  return { db, runner: new OfflineMissionRunner(db) };
}

function fullRegistry(path: string): string {
  const { db, runner } = openRunner(path);
  try {
    return runner.taskRegistry().map(t => t.id + " (status \"" + t.status + "\")").join(", ");
  } finally { db.close(); }
}

test("task result gate: an exact id reads no blocker and resolves in any status", async () => {
  const f = await fresh();
  const { db, runner } = openRunner(f.path);
  try {
    assert.equal(taskResultBlocker(runner, f.pendingId), null);
    assert.equal(taskResultBlocker(runner, f.doneId), null);
    assert.equal(findTaskForResult(runner, f.pendingId).id, f.pendingId);
    assert.equal(findTaskForResult(runner, f.pendingId).status, "PENDING");
    // The unrun task reads no result past the gate (the CLI
    // prints NO_RESULT for it, now a true statement).
    assert.equal(runner.result(findTaskForResult(runner, f.pendingId).id), undefined);
    const doneEntry = findTaskForResult(runner, f.doneId);
    assert.equal(doneEntry.status, "SUCCEEDED");
    assert.equal(runner.result(doneEntry.id)?.task_id, f.doneId);
  } finally { db.close(); f.cleanup(); }
});

test("task result gate: an unknown id names the registry and never an objective", async () => {
  const f = await fresh();
  const { db, runner } = openRunner(f.path);
  try {
    const refusal = taskResultBlocker(runner, "nosuchtask");
    assert.equal(refusal, "Unknown task \"nosuchtask\". Tasks: " + fullRegistry(f.path));
    assert.ok(!refusal!.includes("secret pending objective"));
    assert.ok(!refusal!.includes("secret done objective"));
    assert.throws(() => findTaskForResult(runner, "nosuchtask"), /Unknown task "nosuchtask"/);
  } finally { db.close(); f.cleanup(); }
});

test("task result gate: a folded real id refuses with the fold correction", async () => {
  const f = await fresh();
  const { db, runner } = openRunner(f.path);
  try {
    const folded = f.pendingId.replace(/-/g, "").toUpperCase();
    assert.equal(
      taskResultBlocker(runner, folded),
      "Unknown task \"" + folded + "\". Tasks: " + fullRegistry(f.path) + ". Did you mean \"" + f.pendingId + "\"?",
    );
    assert.throws(() => findTaskForResult(runner, folded), new RegExp("Did you mean \"" + f.pendingId + "\""));
  } finally { db.close(); f.cleanup(); }
});

test("task result gate: an empty registry reads none", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-task-result-gate-"));
  const db = openDatabase(join(dir, "missions.db"));
  db.pragma("foreign_keys = ON");
  try {
    const runner = new OfflineMissionRunner(db);
    assert.equal(taskResultBlocker(runner, "nosuchtask"), "Unknown task \"nosuchtask\". Tasks: none");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("task result gate: result keeps its undefined contract for internal callers", async () => {
  const f = await fresh();
  const { db, runner } = openRunner(f.path);
  try {
    assert.equal(runner.result("nosuchtask"), undefined);
    assert.equal(runner.taskRegistry().length, 2);
  } finally { db.close(); f.cleanup(); }
});
