import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { MissionStore } from "./storage.js";
import { TaskScheduler, resolveTaskAddDependencies, taskAddDependencyBlocker } from "./tasks.js";

// The dependency gate for the task add door
// (refusal-class sweep, 2026-12-02): `sam task add
// --after <ids>` gated its mission code through
// missionCodeBlocker but passed the dependency ids raw
// into TaskScheduler.add, and that seam answers ANY
// unresolvable dep with the one bare line "Dependency
// must belong to mission" (the value not echoed, no
// registry named, no fold correction), so a phantom id,
// every folded form of a real task id of the same
// mission, AND a real task of another mission all died
// on that line, byte-identical (scratch proof
// 2026-12-02: all three exit 1 on the same stderr; the
// exact id created the task), at the door the owner
// uses to plan one mission's task order by hand. The
// CLI door now resolves EVERY --after id FIRST through
// taskAddDependencyBlocker /
// resolveTaskAddDependencies in tasks.ts (the mission's
// own task registry's ONE source for this door) and
// rides only the resolved canonical ids into add, the
// gate running before add so a refused add creates no
// task; an exact dep of this mission still adds past
// the gate. TaskScheduler.add keeps its "Dependency
// must belong to mission" contract for internal callers
// (it has none riding deps today beyond this door).
// Writer-set grading: every task was created by
// TaskScheduler.add with a randomUUID id against a
// registry-validated mission, dependencies are written
// only by add after validating each dep against the
// same mission, and tasks are never deleted, so gating
// phantom deps out phantoms out no stored dependency;
// the unfiltered per-mission list still shows every
// task.

interface Fresh {
  dir: string; path: string; missionId: string; otherMissionId: string;
  firstId: string; secondId: string; foreignId: string;
  cleanup: () => void;
}

function fresh(): Fresh {
  const dir = mkdtempSync(join(tmpdir(), "sam-task-add-dependency-gate-"));
  const path = join(dir, "missions.db");
  const store = new MissionStore(path);
  const db = openDatabase(path);
  db.pragma("foreign_keys = ON");
  let missionId = "";
  let otherMissionId = "";
  let firstId = "";
  let secondId = "";
  let foreignId = "";
  try {
    const tasks = new TaskScheduler(db);
    const mission = store.create("secret mission");
    missionId = mission.id;
    firstId = tasks.add(mission.id, "secret first objective").id;
    secondId = tasks.add(mission.id, "secret second objective", [firstId]).id;
    const other = store.create("secret other mission");
    otherMissionId = other.id;
    foreignId = tasks.add(other.id, "secret foreign objective").id;
  } finally { db.close(); store.close(); }
  return {
    dir, path, missionId, otherMissionId, firstId, secondId, foreignId,
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

function openScheduler(path: string): { db: Database.Database; tasks: TaskScheduler } {
  const db = openDatabase(path);
  db.pragma("foreign_keys = ON");
  return { db, tasks: new TaskScheduler(db) };
}

function missionRegistry(path: string, missionId: string): string {
  const { db, tasks } = openScheduler(path);
  try {
    return tasks.list(missionId).map(t => t.id + " (status \"" + t.status + "\")").join(", ");
  } finally { db.close(); }
}

test("task add dependency gate: exact deps of this mission read no blocker and resolve canonical", () => {
  const f = fresh();
  const { db, tasks } = openScheduler(f.path);
  try {
    const existing = tasks.list(f.missionId);
    assert.equal(taskAddDependencyBlocker(existing, f.firstId), null);
    assert.equal(taskAddDependencyBlocker(existing, f.secondId), null);
    assert.deepEqual(resolveTaskAddDependencies(existing, []), []);
    assert.deepEqual(resolveTaskAddDependencies(existing, [f.firstId, f.secondId]), [f.firstId, f.secondId]);
    // An exact dep adds past the gate, and the stored
    // dependency is the canonical id.
    const added = tasks.add(f.missionId, "third objective", resolveTaskAddDependencies(existing, [f.secondId]));
    assert.equal(added.mission_id, f.missionId);
    assert.equal(tasks.list(f.missionId).length, 3);
  } finally { db.close(); f.cleanup(); }
});

test("task add dependency gate: an unknown dep names this mission's registry and never an objective", () => {
  const f = fresh();
  const { db, tasks } = openScheduler(f.path);
  try {
    const existing = tasks.list(f.missionId);
    const refusal = taskAddDependencyBlocker(existing, "nosuchdep");
    assert.equal(refusal, "Unknown dependency \"nosuchdep\". Mission tasks: " + missionRegistry(f.path, f.missionId));
    assert.ok(!refusal!.includes("secret first objective"));
    assert.ok(!refusal!.includes("secret second objective"));
    assert.ok(!refusal!.includes("secret foreign objective"));
    assert.throws(() => resolveTaskAddDependencies(existing, ["nosuchdep"]), /Unknown dependency "nosuchdep"/);
    // A refused resolution creates nothing (the CLI gate
    // runs before add).
    assert.equal(tasks.list(f.missionId).length, 2);
  } finally { db.close(); f.cleanup(); }
});

test("task add dependency gate: a folded real dep refuses with the fold correction", () => {
  const f = fresh();
  const { db, tasks } = openScheduler(f.path);
  try {
    const existing = tasks.list(f.missionId);
    const folded = f.firstId.replace(/-/g, "").toUpperCase();
    assert.equal(
      taskAddDependencyBlocker(existing, folded),
      "Unknown dependency \"" + folded + "\". Mission tasks: " + missionRegistry(f.path, f.missionId) + ". Did you mean \"" + f.firstId + "\"?",
    );
    assert.throws(() => resolveTaskAddDependencies(existing, [folded]), new RegExp("Did you mean \"" + f.firstId + "\""));
  } finally { db.close(); f.cleanup(); }
});

test("task add dependency gate: a real task of another mission is not a dependency of this one", () => {
  const f = fresh();
  const { db, tasks } = openScheduler(f.path);
  try {
    const existing = tasks.list(f.missionId);
    const refusal = taskAddDependencyBlocker(existing, f.foreignId);
    assert.equal(refusal, "Unknown dependency \"" + f.foreignId + "\". Mission tasks: " + missionRegistry(f.path, f.missionId));
    // The foreign task is not named in this mission's
    // registry, and its objective never enters the line.
    assert.ok(!refusal!.includes(f.foreignId + " (status"));
    assert.ok(!refusal!.includes("secret foreign objective"));
    assert.throws(() => resolveTaskAddDependencies(existing, [f.foreignId]), /Unknown dependency/);
    // The same id is an exact dep of its OWN mission.
    assert.equal(taskAddDependencyBlocker(tasks.list(f.otherMissionId), f.foreignId), null);
  } finally { db.close(); f.cleanup(); }
});

test("task add dependency gate: an empty mission registry reads none", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-task-add-dependency-gate-"));
  const path = join(dir, "missions.db");
  const store = new MissionStore(path);
  const db = openDatabase(path);
  db.pragma("foreign_keys = ON");
  try {
    const tasks = new TaskScheduler(db);
    const mission = store.create("empty mission");
    assert.deepEqual(tasks.list(mission.id), []);
    assert.equal(taskAddDependencyBlocker(tasks.list(mission.id), "nosuchdep"), "Unknown dependency \"nosuchdep\". Mission tasks: none");
    assert.deepEqual(resolveTaskAddDependencies(tasks.list(mission.id), []), []);
  } finally { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("task add dependency gate: add keeps its bare contract for internal callers, and no stored dep is phantomed out", () => {
  const f = fresh();
  const { db, tasks } = openScheduler(f.path);
  try {
    assert.throws(() => tasks.add(f.missionId, "direct objective", ["nosuchdep"]), /^Error: Dependency must belong to mission$/);
    assert.throws(() => tasks.add(f.missionId, "direct objective", [f.foreignId]), /^Error: Dependency must belong to mission$/);
    // Every stored task still lists under its mission,
    // unfiltered.
    assert.equal(tasks.list(f.missionId).length, 2);
    assert.equal(tasks.list(f.otherMissionId).length, 1);
  } finally { db.close(); f.cleanup(); }
});
