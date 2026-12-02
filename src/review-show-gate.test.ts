import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findTeamRunForReviewShow, listTeamRuns, reviewShowBlocker, type TeamRunRecord } from "./team-runtime.js";

// The registry gate for the review show door
// (refusal-class sweep, 2026-12-02): `sam review show
// <id>` rode listTeamRuns with a raw id and threw the
// bare "Unknown team run" for a phantom id and for
// every folded form of a real run id (scratch proof
// 2026-12-02: both died on that one line, exit 1,
// byte-identical, the value not echoed, no registry
// named, no fold correction; the exact id read the run
// back and no id read the latest; live proof the same
// run: the live registry is genuinely empty, review
// list [], and a phantom show still died on the same
// bare line), at the door the owner uses to read back
// one standing team run's review trail. The CLI door
// now resolves a GIVEN id through reviewShowBlocker /
// findTeamRunForReviewShow in team-runtime.ts (the
// team-run registry's ONE source for this door: an
// exact id in any status reads no blocker, anything
// else refuses with the value echoed and the runs
// named by id, status, worker, and reviewer only - a
// run's task and result never enter a refusal - plus a
// fold correction when exactly one run id matches
// folded for case and separators), riding only the
// resolved canonical id into the read. No id keeps
// reading the latest run past no gate at all.
// listTeamRuns keeps its [] contract for internal
// callers (teamStatus and the review list door ride
// it). Writer-set grading: every run was created by
// runStandingTeam with a randomUUID id and runs are
// never deleted, so gating phantom ids out phantoms
// out no stored record; the unfiltered registry still
// shows every record.

const RUN_ID = "a1b2c3d4-e5f6-47a8-b9c0-d1e2f3a4b5c6";
const RUN2_ID = "b2c3d4e5-f6a7-48b9-c0d1-e2f3a4b5c6d7";

function run(id: string, extra: Partial<TeamRunRecord> = {}): TeamRunRecord {
  return {
    id, lead: "sam", task: "Secret task alpha-x", status: "done", worker: "ada", reviewer: "cy",
    workerModel: "builder-model", reviewerModel: "reviewer-model", rounds: 1, calls: 2,
    budget: { maxRounds: 3, maxCalls: 8 }, verdict: "approve", result: "Secret result beta-y",
    createdAt: "2026-11-01T00:00:00.000Z", finishedAt: "2026-11-01T00:05:00.000Z", chatId: null, ...extra,
  };
}

function fresh(runs: TeamRunRecord[]): string {
  const root = mkdtempSync(join(tmpdir(), "sam-review-show-gate-"));
  if (runs.length) {
    mkdirSync(join(root, ".sam"), { recursive: true });
    writeFileSync(join(root, ".sam", "team-runs.json"), JSON.stringify(runs));
    // The first read migrates the legacy file into the store.
    assert.equal(listTeamRuns(root).length, runs.length);
  }
  return root;
}

function fullRegistry(root: string): string {
  return listTeamRuns(root).map(r => r.id + " (status \"" + r.status + "\", worker \"" + r.worker + "\", reviewer \"" + r.reviewer + "\")").join(", ");
}

test("review show gate: an exact run id reads no blocker and resolves in any status", () => {
  const root = fresh([run(RUN_ID), run(RUN2_ID, { status: "blocked", verdict: "request-changes" })]);
  try {
    assert.equal(reviewShowBlocker(root, RUN_ID), null);
    assert.equal(reviewShowBlocker(root, RUN2_ID), null);
    assert.equal(findTeamRunForReviewShow(root, RUN_ID).id, RUN_ID);
    const blocked = findTeamRunForReviewShow(root, RUN2_ID);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.task, "Secret task alpha-x");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review show gate: an unknown run id names the registry and never a task or result", () => {
  const root = fresh([run(RUN_ID)]);
  try {
    const refusal = reviewShowBlocker(root, "nosuchrun");
    assert.equal(refusal, "Unknown team run \"nosuchrun\". Team runs: " + fullRegistry(root));
    assert.ok(!refusal!.includes("Secret task alpha-x"));
    assert.ok(!refusal!.includes("Secret result beta-y"));
    assert.throws(() => findTeamRunForReviewShow(root, "nosuchrun"), /Unknown team run "nosuchrun"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review show gate: a folded real run id refuses with the fold correction", () => {
  const root = fresh([run(RUN_ID)]);
  try {
    const folded = RUN_ID.replace(/-/g, "").toUpperCase();
    assert.equal(
      reviewShowBlocker(root, folded),
      "Unknown team run \"" + folded + "\". Team runs: " + fullRegistry(root) + ". Did you mean \"" + RUN_ID + "\"?",
    );
    assert.throws(() => findTeamRunForReviewShow(root, folded), new RegExp("Did you mean \"" + RUN_ID + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review show gate: an empty team-run registry reads none", () => {
  const root = fresh([]);
  try {
    assert.equal(reviewShowBlocker(root, "nosuchrun"), "Unknown team run \"nosuchrun\". Team runs: none");
    assert.throws(() => findTeamRunForReviewShow(root, "nosuchrun"), /Team runs: none/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("review show gate: the resolved id reads the run back and the raw seam keeps its contract", () => {
  const root = fresh([run(RUN_ID), run(RUN2_ID, { status: "failed", verdict: null, result: null })]);
  try {
    const resolved = findTeamRunForReviewShow(root, RUN2_ID);
    assert.equal(resolved.id, RUN2_ID);
    assert.equal(resolved.status, "failed");
    // The raw seam keeps its contract for internal callers,
    // and no stored record is phantomed out by the gate.
    assert.equal(listTeamRuns(root).find(r => r.id === "nosuchrun"), undefined);
    assert.equal(listTeamRuns(root).length, 2);
    assert.deepEqual(listTeamRuns(root).map(r => r.id), [RUN_ID, RUN2_ID]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
