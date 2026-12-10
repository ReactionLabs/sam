import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertArtifactCreatedAt, createArtifact, getArtifact, getArtifactVersion,
  listArtifactVersions, listArtifacts, updateArtifact, type Artifact,
} from "./artifacts.js";

// Artifact createdAt grading (gap found 2026-12-10,
// hourly run 08:04 EST, proven in that run's
// research): rowToArtifact cast the stored created_at
// straight to string, so createdAt rode the fold
// ungraded while createdAt IS the artifact's creation
// stamp (the dashboard library and registry gates
// order and describe artifacts by it, the reading
// shell names when a deliverable was made,
// updateArtifact carries the stored head createdAt
// forward unchanged, and listArtifactVersions stamps
// each version's own creation from its row's
// created_at). Beside one clean record, records
// stored with head created_at "", " ", "not-a-date",
// or "2026-13-40T99:99:99.999Z" all read back raw
// through listArtifacts() and getArtifact() unnamed,
// updateArtifact against the empty-createdAt record
// succeeded and carried the poisoned "" forward, and
// version rows stored with created_at "not-a-date"
// read back raw through listArtifactVersions(). The
// folds now grade every createdAt through
// assertArtifactCreatedAt beside assertArtifactId,
// assertArtifactProfile, assertArtifactTitle, and
// assertArtifactVersion: a string with a finite
// Date.parse (createArtifact stamps head and version
// row from one new Date().toISOString(), and
// updateArtifact stamps only the new version row's,
// whose only stored shape that is), and the grade
// rides the store's validation exemption, so no
// artifact-failed line is ledgered for it. The stored
// value never enters the error. This is the artifacts
// registry grading series' fifth field, after id,
// profile, title, and version.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-artifact-createdat-shape-"));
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

/** Re-key one stored artifact's head created_at the
 *  way a pre-grade record or a hand edit of
 *  artifacts.db leaves it. */
function poisonHeadCreatedAt(root: string, id: string, createdAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifacts SET created_at=? WHERE id=?").run(createdAt as string, id);
  } finally { db.close(); }
}

/** Re-key one stored artifact's version rows'
 *  created_at the way a pre-grade record or a hand
 *  edit leaves them. */
function poisonVersionRowCreatedAt(root: string, id: string, createdAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifact_versions SET created_at=? WHERE artifact_id=?").run(createdAt as string, id);
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" }).length;
}

test("artifact-createdat-shape: the grade dies named on every createdAt outside the writers' shape", () => {
  for (const bad of ["", " ", "not-a-date", "2026-13-40T99:99:99.999Z", 42, null, undefined, true, {}, []]) {
    assert.throws(
      () => assertArtifactCreatedAt(record({ createdAt: bad as string })),
      /Artifact createdAt is not a valid timestamp/,
    );
  }
  assert.doesNotThrow(() => assertArtifactCreatedAt(record()));
  assert.doesNotThrow(() => assertArtifactCreatedAt(record({ createdAt: "2026-12-10T12:03:32.163Z" })));
});

test("artifact-createdat-shape: a poisoned head createdAt fails the registry read named, with no artifact-failed line", () => {
  const root = scratch();
  try {
    createArtifact(root, { profile: "sam", title: "Clean", kind: "markdown", content: "# clean" });
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonHeadCreatedAt(root, bad.id, "not-a-date");
    assert.throws(() => listArtifacts(root), /Artifact createdAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-createdat-shape: a poisoned head createdAt fails the single and version reads named and stops the update that would carry it forward", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonHeadCreatedAt(root, bad.id, "");
    assert.throws(() => getArtifact(root, bad.id), /Artifact createdAt is not a valid timestamp/);
    assert.throws(() => getArtifactVersion(root, bad.id, 1), /Artifact createdAt is not a valid timestamp/);
    assert.throws(() => updateArtifact(root, bad.id, { profile: "sam", content: "# bad v2" }), /Artifact createdAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-createdat-shape: a poisoned version-row createdAt stops the versions list named", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionRowCreatedAt(root, bad.id, "2026-13-40T99:99:99.999Z");
    assert.throws(() => listArtifactVersions(root, bad.id), /Artifact createdAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-createdat-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    const beta = createArtifact(root, { profile: "sam", title: "Beta", kind: "html", content: "<h1>Beta</h1>" });
    assert.equal(Number.isFinite(Date.parse(alpha.createdAt)), true);
    assert.deepEqual(listArtifacts(root, "sam").map(a => a.id).sort(), [alpha.id, beta.id].sort());
    const updated = updateArtifact(root, alpha.id, { profile: "sam", content: "# Alpha v2" });
    assert.equal(updated.createdAt, alpha.createdAt);
    assert.equal(getArtifact(root, alpha.id, "sam")?.createdAt, alpha.createdAt);
    assert.equal(getArtifactVersion(root, alpha.id, 1, "sam")?.createdAt, alpha.createdAt);
    assert.deepEqual(listArtifactVersions(root, alpha.id, "sam").map(v => v.createdAt), [alpha.createdAt, updated.updatedAt]);
    assert.equal(getArtifact(root, beta.id, "sam")?.createdAt, beta.createdAt);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-createdat-shape: every poisoned head value from the research list dies named on the list read", () => {
  for (const bad of ["", " ", "not-a-date", "2026-13-40T99:99:99.999Z"]) {
    const root = scratch();
    try {
      const a = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
      poisonHeadCreatedAt(root, a.id, bad);
      assert.throws(() => listArtifacts(root), /Artifact createdAt is not a valid timestamp/);
      assert.equal(storeFailedLines(root), 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
