import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  ARTIFACT_CONTENT_MAX_BYTES, assertArtifactContent, createArtifact, getArtifact,
  getArtifactVersion, listArtifactVersions, listArtifacts, updateArtifact,
  type Artifact,
} from "./artifacts.js";

// Artifact content grading (gap found 2026-12-10,
// hourly run 10:04 EST, proven in that run's
// research): rowToArtifact cast the stored
// version-row content straight to string, so content
// rode the fold ungraded while content IS the
// artifact itself (the reading shell renders it, the
// content path serves it raw, the summaries and the
// versions list carry its byte count, and
// updateArtifact's prior read serves the record whose
// content it is about to supersede). Beside one clean
// record, version rows stored with content "", " ",
// or a 1,000,001-byte string all read back raw
// through getArtifact() and getArtifactVersion()
// unnamed, listArtifactVersions() served byte counts
// derived from the poisoned content, and
// updateArtifact against the empty-content record
// succeeded. The folds now grade every content
// through assertArtifactContent beside
// assertArtifactId, assertArtifactProfile,
// assertArtifactTitle, assertArtifactVersion,
// assertArtifactCreatedAt, and
// assertArtifactUpdatedAt: a string, non-empty after
// trim, at most ARTIFACT_CONTENT_MAX_BYTES bytes
// (createArtifact and updateArtifact both pass
// content through validateContent), and the grade
// rides the store's validation exemption, so no
// artifact-failed line is ledgered for it. The
// stored content never enters the error. This is
// the artifacts registry grading series' seventh
// field, after id, profile, title, version,
// createdAt, and updatedAt.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-artifact-content-shape-"));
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

/** Re-key one stored artifact's version-row content
 *  the way a pre-grade record or a hand edit of
 *  artifacts.db leaves it. With a version given, only
 *  that version's row moves; otherwise every row. */
function poisonVersionContent(root: string, id: string, content: unknown, version?: number): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    if (version === undefined) {
      db.prepare("UPDATE artifact_versions SET content=? WHERE artifact_id=?").run(content as string, id);
    } else {
      db.prepare("UPDATE artifact_versions SET content=? WHERE artifact_id=? AND version=?").run(content as string, id, version);
    }
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" }).length;
}

test("artifact-content-shape: the grade dies named on every content outside the writers' shape", () => {
  for (const bad of ["", " ", "x".repeat(ARTIFACT_CONTENT_MAX_BYTES + 1), 42, null, undefined, true, {}, []]) {
    assert.throws(
      () => assertArtifactContent(record({ content: bad as string })),
      /Artifact content is not valid artifact content/,
    );
  }
  assert.doesNotThrow(() => assertArtifactContent(record()));
  assert.doesNotThrow(() => assertArtifactContent(record({ content: "x".repeat(ARTIFACT_CONTENT_MAX_BYTES) })));
});

test("artifact-content-shape: a poisoned current content fails the registry read named, with no artifact-failed line", () => {
  const root = scratch();
  try {
    createArtifact(root, { profile: "sam", title: "Clean", kind: "markdown", content: "# clean" });
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionContent(root, bad.id, "");
    assert.throws(() => listArtifacts(root), /Artifact content is not valid artifact content/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-content-shape: a poisoned current content fails the single read named and stops the update whose prior read serves it", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionContent(root, bad.id, " ");
    assert.throws(() => getArtifact(root, bad.id), /Artifact content is not valid artifact content/);
    assert.throws(() => updateArtifact(root, bad.id, { profile: "sam", content: "# bad v2" }), /Artifact content is not valid artifact content/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-content-shape: a poisoned older version row stops the version read and the versions list named, while the head read stays clean", () => {
  const root = scratch();
  try {
    const a = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    updateArtifact(root, a.id, { profile: "sam", content: "# Alpha v2" });
    poisonVersionContent(root, a.id, "", 1);
    assert.throws(() => getArtifactVersion(root, a.id, 1), /Artifact content is not valid artifact content/);
    assert.throws(() => listArtifactVersions(root, a.id), /Artifact content is not valid artifact content/);
    assert.equal(getArtifact(root, a.id)?.content, "# Alpha v2");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-content-shape: every poisoned value from the research list dies named on the single read", () => {
  for (const bad of ["", " ", "x".repeat(ARTIFACT_CONTENT_MAX_BYTES + 1)]) {
    const root = scratch();
    try {
      const a = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
      poisonVersionContent(root, a.id, bad);
      assert.throws(() => getArtifact(root, a.id), /Artifact content is not valid artifact content/);
      assert.equal(storeFailedLines(root), 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("artifact-content-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    const beta = createArtifact(root, { profile: "sam", title: "Beta", kind: "html", content: "<h1>Beta</h1>" });
    assert.deepEqual(listArtifacts(root, "sam").map(a => a.id).sort(), [alpha.id, beta.id].sort());
    const updated = updateArtifact(root, alpha.id, { profile: "sam", content: "# Alpha v2" });
    assert.equal(getArtifact(root, alpha.id, "sam")?.content, "# Alpha v2");
    assert.equal(getArtifactVersion(root, alpha.id, 1, "sam")?.content, "# Alpha");
    assert.equal(getArtifactVersion(root, alpha.id, 2, "sam")?.content, "# Alpha v2");
    assert.deepEqual(listArtifactVersions(root, alpha.id, "sam").map(v => v.contentBytes), [7, 10]);
    assert.equal(getArtifact(root, beta.id, "sam")?.content, "<h1>Beta</h1>");
    assert.equal(updated.content, "# Alpha v2");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
