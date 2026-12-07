import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TASK_BATTERY_VERSION, findBatteryVersionForShow, listTaskBatteryRuns,
  readTaskBattery, recordTaskBattery, storedBatteryVersions,
  taskBatteryShowBlocker, type TaskBatteryRun,
} from "./task-battery.js";

// The registry gate for the battery show door
// (refusal-class sweep, 2026-12-02): `sam battery show
// --version <id>` never reached readTaskBattery at all -
// the subcommand's --version option collides with
// commander's program version flag, so EVERY value (the
// exact stored version, a folded form, and a phantom)
// printed "0.1.0" and exited 0 (live proof 2026-12-02:
// --version s4.1, --version S4.1, and --version
// nosuchversion all printed 0.1.0 exit 0, while bare
// `battery show` read the stored s4.1 run back and
// `battery versions` listed ["s4.1"]), at the door the
// owner uses to read back one battery version's stored
// scorecard. Behind the collision, readTaskBattery
// answers an unknown version with null by contract, so
// a phantom, a folded form, and a never-run version
// would all have read null exit 0 byte-identical. The
// option now rides --at-version (the artifacts show
// precedent for this exact collision), and the CLI door
// resolves a GIVEN version through taskBatteryShowBlocker
// / findBatteryVersionForShow in task-battery.ts (the
// battery version registry's ONE source for this door:
// the distinct stored versions plus the current
// version, described by version labels only - no
// scorecard content ever enters a refusal - plus a fold
// correction when exactly one candidate matches folded
// for case and separators), riding only the resolved
// canonical version into readTaskBattery. An exact
// current version with no stored runs still reads null
// past the gate, now a true statement about the real
// current version; no --at-version keeps reading the
// current version. readTaskBattery keeps its null
// contract for internal callers. Writer-set grading:
// every stored run was recorded by recordTaskBattery
// under the battery version current at its build, runs
// are never deleted, and the current version is a code
// constant, so gating unknown versions out phantoms out
// no stored record; the unfiltered registry still shows
// every record.

const OLD_VERSION = "s3.9";
const EVIDENCE = "zorblax quindle evidence words";

function fixtureRun(version: string, at = "2026-11-15T13:00:00.000Z"): TaskBatteryRun {
  return {
    version,
    at,
    execution: "harness",
    liveRun: "not-requested",
    overall: { passed: 4, total: 5 },
    cases: [{
      id: "research-citations", label: "Research with citations",
      passed: true, evidence: EVIDENCE, durationMs: 12, execution: "harness",
    }],
    note: "fixture",
  };
}

function fresh(versions: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "sam-battery-show-gate-"));
  for (const v of versions) recordTaskBattery(root, fixtureRun(v));
  return root;
}

test("battery show gate: an exact stored version and the exact current version read no blocker", () => {
  const root = fresh([OLD_VERSION, TASK_BATTERY_VERSION]);
  try {
    assert.equal(taskBatteryShowBlocker(root, OLD_VERSION), null);
    assert.equal(taskBatteryShowBlocker(root, TASK_BATTERY_VERSION), null);
    assert.equal(findBatteryVersionForShow(root, OLD_VERSION), OLD_VERSION);
    assert.equal(findBatteryVersionForShow(root, TASK_BATTERY_VERSION), TASK_BATTERY_VERSION);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("battery show gate: the exact current version reads no blocker on an install with no runs", () => {
  const root = fresh([]);
  try {
    assert.equal(taskBatteryShowBlocker(root, TASK_BATTERY_VERSION), null);
    assert.equal(findBatteryVersionForShow(root, TASK_BATTERY_VERSION), TASK_BATTERY_VERSION);
    // Past the gate the current version still reads null:
    // a true statement that it has never run.
    assert.equal(readTaskBattery(root, findBatteryVersionForShow(root, TASK_BATTERY_VERSION)), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("battery show gate: an unknown version names the registry and never scorecard content", () => {
  const root = fresh([OLD_VERSION, TASK_BATTERY_VERSION]);
  try {
    const refusal = taskBatteryShowBlocker(root, "nosuchversion");
    assert.equal(
      refusal,
      "Unknown battery version \"nosuchversion\". Battery versions: " + OLD_VERSION + ", " + TASK_BATTERY_VERSION + " (current)",
    );
    assert.ok(!refusal!.includes(EVIDENCE));
    assert.throws(() => findBatteryVersionForShow(root, "nosuchversion"), /Unknown battery version "nosuchversion"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("battery show gate: a folded stored version refuses with the fold correction", () => {
  const root = fresh([OLD_VERSION]);
  try {
    const folded = OLD_VERSION.toUpperCase();
    assert.equal(
      taskBatteryShowBlocker(root, folded),
      "Unknown battery version \"" + folded + "\". Battery versions: " + OLD_VERSION + ", " + TASK_BATTERY_VERSION + " (current). Did you mean \"" + OLD_VERSION + "\"?",
    );
    assert.throws(() => findBatteryVersionForShow(root, folded), new RegExp("Did you mean \"" + OLD_VERSION + "\""));
    // The separator-stripped fold corrects the same way.
    assert.throws(() => findBatteryVersionForShow(root, OLD_VERSION.replace(".", "")), new RegExp("Did you mean \"" + OLD_VERSION + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("battery show gate: a folded current version refuses with the fold correction on an empty registry", () => {
  const root = fresh([]);
  try {
    const folded = TASK_BATTERY_VERSION.toUpperCase();
    assert.equal(
      taskBatteryShowBlocker(root, folded),
      "Unknown battery version \"" + folded + "\". Battery versions: " + TASK_BATTERY_VERSION + " (current). Did you mean \"" + TASK_BATTERY_VERSION + "\"?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("battery show gate: the resolved version reads its run back and the raw seam keeps its contract", () => {
  const root = fresh([OLD_VERSION, TASK_BATTERY_VERSION]);
  try {
    const resolved = findBatteryVersionForShow(root, OLD_VERSION);
    const run = readTaskBattery(root, resolved);
    assert.equal(run?.version, OLD_VERSION);
    assert.equal(run?.cases[0].evidence, EVIDENCE);
    // The raw seam keeps its contract for internal callers,
    // and no stored record is phantomed out by the gate.
    assert.equal(readTaskBattery(root, "nosuchversion"), null);
    assert.deepEqual(storedBatteryVersions(root), [OLD_VERSION, TASK_BATTERY_VERSION]);
    assert.equal(listTaskBatteryRuns(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
