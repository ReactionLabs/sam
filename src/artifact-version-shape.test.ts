import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertArtifactVersion, createArtifact, getArtifact, getArtifactVersion,
  listArtifactVersions, listArtifacts, updateArtifact, type Artifact,
} from "./artifacts.js";

// Artifact version grading (gap found 2026-12-10,
// hourly run 07:04 EST, proven in that run's
// research): rowToArtifact cast the stored
// current_version straight to number, so version rode
// the fold ungraded while version IS the artifact's
// revision counter (the reading shell and dashboard
// name it, the registry gates describe artifacts by
// it, updateArtifact computes the next version as the
// stored version + 1, and the lifecycle ledger
// summaries stamp it). Beside one clean record,
// records stored with head current_version and their
// version row both re-keyed to 0, -1, 1.5, "x", or
// 1e20 all read back raw through listArtifacts() and
// getArtifact() unnamed, version rows re-keyed alone
// read back raw through listArtifactVersions(),
// updateArtifact against the version-0 record
// succeeded and bumped it to 1, and getArtifactVersion
// returned version 1 cleanly for a record whose head
// current_version was 0. The folds now grade every
// version through assertArtifactVersion beside
// assertArtifactId, assertArtifactProfile, and
// assertArtifactTitle: a safe integer >= 1
// (createArtifact and updateArtifact, the only
// writers, stamp 1 and current.version + 1 to both
// stored copies, whose only stored shape that is),
// and the grade rides the store's validation
// exemption, so no artifact-failed line is ledgered
// for it. The stored value never enters the error.
// This is the artifacts registry grading series'
// fourth field, after id, profile, and title.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-artifact-version-shape-"));
}

function record(over: Partial<Artifact> = {}): Artifact {
  return {
    id: "21ea4fed-b920-40fa-8c32-45f129c62a1b", title: "Alpha", kind: "markdown",
    profile: "sam", version: 1, createdAt: "2026-11-10T13:13:29.115Z",
    updatedAt: "2026-11-10T13:13:29.115Z",
    createdBy: { profile: "sam", chatId: null, jobId: null, sources: [] },
    content: "# Alpha", ...over,
  };
}

/** Re-key one stored artifact's head current_version
 *  the way a pre-grade record or a hand edit of
 *  artifacts.db leaves it. */
function poisonHeadVersion(root: string, id: string, version: unknown): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifacts SET current_version=? WHERE id=?").run(version as number, id);
  } finally { db.close(); }
}

/** Re-key one stored artifact's version rows the way a
 *  pre-grade record or a hand edit leaves them. */
function poisonVersionRow(root: string, id: string, version: unknown): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifact_versions SET version=? WHERE artifact_id=?").run(version as number, id);
  } finally { db.close(); }
}

/** Re-key both stored copies together (the hand-edit
 *  shape the current-version JOIN matches). */
function poisonBothVersions(root: string, id: string, version: unknown): void {
  poisonVersionRow(root, id, version);
  poisonHeadVersion(root, id, version);
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" }).length;
}

test("artifact-version-shape: the grade dies named on every version outside the writers' shape", () => {
  for (const bad of [0, -1, 1.5, "2", "x", Number.NaN, Number.MAX_SAFE_INTEGER + 1, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertArtifactVersion(record({ version: bad as number })),
      /Artifact version is not a valid artifact version/,
    );
  }
  assert.doesNotThrow(() => assertArtifactVersion(record()));
  assert.doesNotThrow(() => assertArtifactVersion(record({ version: 2 })));
  assert.doesNotThrow(() => assertArtifactVersion(record({ version: Number.MAX_SAFE_INTEGER })));
});

test("artifact-version-shape: a poisoned version fails the registry read named, with no artifact-failed line", () => {
  const root = scratch();
  try {
    createArtifact(root, { profile: "sam", title: "Clean", kind: "markdown", content: "# clean" });
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonBothVersions(root, bad.id, 0);
    assert.throws(() => listArtifacts(root), /Artifact version is not a valid artifact version/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-version-shape: a poisoned version fails the single read named and stops the update that would bump it", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonBothVersions(root, bad.id, -1);
    assert.throws(() => getArtifact(root, bad.id), /Artifact version is not a valid artifact version/);
    assert.throws(() => updateArtifact(root, bad.id, { profile: "sam", content: "# bad v2" }), /Artifact version is not a valid artifact version/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-version-shape: a poisoned version row stops the versions list named", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionRow(root, bad.id, 2.5);
    assert.throws(() => listArtifactVersions(root, bad.id), /Artifact version is not a valid artifact version/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-version-shape: a poisoned head version stops the version read named", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonHeadVersion(root, bad.id, 0);
    assert.throws(() => getArtifactVersion(root, bad.id, 1), /Artifact version is not a valid artifact version/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-version-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    const beta = createArtifact(root, { profile: "sam", title: "Beta", kind: "html", content: "<h1>Beta</h1>" });
    assert.equal(alpha.version, 1);
    assert.deepEqual(listArtifacts(root, "sam").map(a => a.version).sort(), [1, 1]);
    const updated = updateArtifact(root, alpha.id, { profile: "sam", content: "# Alpha v2" });
    assert.equal(updated.version, 2);
    assert.equal(getArtifact(root, alpha.id, "sam")?.version, 2);
    assert.equal(getArtifactVersion(root, alpha.id, 1, "sam")?.version, 1);
    assert.equal(getArtifactVersion(root, alpha.id, 2, "sam")?.version, 2);
    assert.deepEqual(listArtifactVersions(root, alpha.id, "sam").map(v => v.version), [1, 2]);
    assert.equal(getArtifact(root, beta.id, "sam")?.version, 1);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
