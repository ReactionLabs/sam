import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertArtifactUpdatedAt, createArtifact, getArtifact, getArtifactVersion,
  listArtifactVersions, listArtifacts, updateArtifact, type Artifact,
} from "./artifacts.js";

// Artifact updatedAt grading (gap found 2026-12-10,
// hourly run 09:04 EST, proven in that run's
// research): rowToArtifact cast the stored updated_at
// straight to string, so updatedAt rode the fold
// ungraded while updatedAt IS the artifact's
// last-revision stamp (the dashboard library and
// listArtifacts order by it, the reading shell names
// when a deliverable was last revised, and
// getArtifactVersion serves each version's own
// revision moment as its updatedAt from the version
// row's created_at, the copy the 08:04 createdAt run
// explicitly left for this field). Beside one clean
// record, records stored with head updated_at "",
// " ", "not-a-date", or "2026-13-40T99:99:99.999Z" all
// read back raw through listArtifacts() and
// getArtifact() unnamed, updateArtifact against the
// empty-updatedAt record succeeded, and a version row
// stored with created_at "not-a-date" read back raw
// through getArtifactVersion() as its updatedAt. The
// folds now grade every updatedAt through
// assertArtifactUpdatedAt beside assertArtifactId,
// assertArtifactProfile, assertArtifactTitle,
// assertArtifactVersion, and assertArtifactCreatedAt:
// a string with a finite Date.parse (createArtifact
// stamps the head's updated_at from the same new
// Date().toISOString() as its created_at, and
// updateArtifact stamps the head's updated_at and the
// new version row's created_at from one now), and the
// grade rides the store's validation exemption, so no
// artifact-failed line is ledgered for it. The stored
// value never enters the error. This is the artifacts
// registry grading series' sixth field, after id,
// profile, title, version, and createdAt.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-artifact-updatedat-shape-"));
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

/** Re-key one stored artifact's head updated_at the
 *  way a pre-grade record or a hand edit of
 *  artifacts.db leaves it. */
function poisonHeadUpdatedAt(root: string, id: string, updatedAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifacts SET updated_at=? WHERE id=?").run(updatedAt as string, id);
  } finally { db.close(); }
}

/** Re-key one stored artifact's version rows'
 *  created_at (the column getArtifactVersion serves
 *  as its updatedAt) the way a pre-grade record or a
 *  hand edit leaves them. */
function poisonVersionRowCreatedAt(root: string, id: string, createdAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifact_versions SET created_at=? WHERE artifact_id=?").run(createdAt as string, id);
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" }).length;
}

test("artifact-updatedat-shape: the grade dies named on every updatedAt outside the writers' shape", () => {
  for (const bad of ["", " ", "not-a-date", "2026-13-40T99:99:99.999Z", 42, null, undefined, true, {}, []]) {
    assert.throws(
      () => assertArtifactUpdatedAt(record({ updatedAt: bad as string })),
      /Artifact updatedAt is not a valid timestamp/,
    );
  }
  assert.doesNotThrow(() => assertArtifactUpdatedAt(record()));
  assert.doesNotThrow(() => assertArtifactUpdatedAt(record({ updatedAt: "2026-12-10T12:03:32.163Z" })));
});

test("artifact-updatedat-shape: a poisoned head updatedAt fails the registry read named, with no artifact-failed line", () => {
  const root = scratch();
  try {
    createArtifact(root, { profile: "sam", title: "Clean", kind: "markdown", content: "# clean" });
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonHeadUpdatedAt(root, bad.id, "not-a-date");
    assert.throws(() => listArtifacts(root), /Artifact updatedAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-updatedat-shape: a poisoned head updatedAt fails the single read named and stops the update whose prior read serves it", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonHeadUpdatedAt(root, bad.id, "");
    assert.throws(() => getArtifact(root, bad.id), /Artifact updatedAt is not a valid timestamp/);
    assert.throws(() => updateArtifact(root, bad.id, { profile: "sam", content: "# bad v2" }), /Artifact updatedAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-updatedat-shape: a poisoned version-row createdAt stops the version read named, as its updatedAt", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionRowCreatedAt(root, bad.id, "2026-13-40T99:99:99.999Z");
    assert.throws(() => getArtifactVersion(root, bad.id, 1), /Artifact updatedAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-updatedat-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    const beta = createArtifact(root, { profile: "sam", title: "Beta", kind: "html", content: "<h1>Beta</h1>" });
    assert.equal(alpha.updatedAt, alpha.createdAt);
    assert.equal(Number.isFinite(Date.parse(alpha.updatedAt)), true);
    assert.deepEqual(listArtifacts(root, "sam").map(a => a.id).sort(), [alpha.id, beta.id].sort());
    const updated = updateArtifact(root, alpha.id, { profile: "sam", content: "# Alpha v2" });
    assert.equal(getArtifact(root, alpha.id, "sam")?.updatedAt, updated.updatedAt);
    assert.equal(getArtifactVersion(root, alpha.id, 1, "sam")?.updatedAt, alpha.createdAt);
    assert.equal(getArtifactVersion(root, alpha.id, 2, "sam")?.updatedAt, updated.updatedAt);
    assert.deepEqual(listArtifactVersions(root, alpha.id, "sam").map(v => v.createdAt), [alpha.createdAt, updated.updatedAt]);
    assert.equal(getArtifact(root, beta.id, "sam")?.updatedAt, beta.updatedAt);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-updatedat-shape: every poisoned head value from the research list dies named on the list read", () => {
  for (const bad of ["", " ", "not-a-date", "2026-13-40T99:99:99.999Z"]) {
    const root = scratch();
    try {
      const a = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
      poisonHeadUpdatedAt(root, a.id, bad);
      assert.throws(() => listArtifacts(root), /Artifact updatedAt is not a valid timestamp/);
      assert.equal(storeFailedLines(root), 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
