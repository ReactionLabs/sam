import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertArtifactTitle, createArtifact, getArtifact, getArtifactVersion,
  listArtifactVersions, listArtifacts, updateArtifact, type Artifact,
} from "./artifacts.js";

// Artifact title grading (gap found 2026-12-10, hourly
// run 06:04 EST, proven in that run's research):
// rowToArtifact cast the stored title straight to
// string, so title rode the fold ungraded while title
// IS the artifact's name (the reading shell renders it,
// the dashboard library lists by it, the lifecycle
// ledger summaries quote it, and updateArtifact carries
// the stored head title forward into the next version).
// Beside one clean record, artifacts stored with head
// title "", " ", " padded", "padded ", or a
// 161-character title all read back raw through
// listArtifacts() and getArtifact() unnamed, and
// updateArtifact against the empty-title record
// succeeded and carried the poisoned "" into version 2;
// separately, version rows stored with those titles
// read back raw through getArtifactVersion() and
// listArtifactVersions(). The folds now grade every
// title through assertArtifactTitle beside
// assertArtifactId and assertArtifactProfile: a string
// that is its own trim with length 1 to
// ARTIFACT_TITLE_MAX_CHARS (createArtifact and
// updateArtifact, the only writers, pass every title
// through validateTitle, whose only stored shape that
// is), and the grade rides the store's validation
// exemption, so no artifact-failed line is ledgered for
// it. The stored value never enters the error - a title
// is owner content. This is the artifacts registry
// grading series' third field, after id and profile.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-artifact-title-shape-"));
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

/** Re-title one stored artifact's head row the way a
 *  pre-grade record or a hand edit of artifacts.db
 *  leaves it. */
function poisonHeadTitle(root: string, id: string, title: string): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifacts SET title=? WHERE id=?").run(title, id);
  } finally { db.close(); }
}

/** Re-title one stored artifact's version rows the way
 *  a pre-grade record or a hand edit leaves them. */
function poisonVersionTitle(root: string, id: string, title: string): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifact_versions SET title=? WHERE artifact_id=?").run(title, id);
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" }).length;
}

test("artifact-title-shape: the grade dies named on every title outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [42, "", " ", " padded", "padded ", "x".repeat(161), null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertArtifactTitle(record({ title: bad as string })),
      /Artifact title is not a valid artifact title/,
    );
  }
  assert.doesNotThrow(() => assertArtifactTitle(record()));
  assert.doesNotThrow(() => assertArtifactTitle(record({ title: "x".repeat(160) })));
  assert.doesNotThrow(() => assertArtifactTitle(record({ title: "A title with spaces inside" })));
  assert.throws(
    () => assertArtifactTitle(record({ title: " SECRET TITLE " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SECRET TITLE"),
  );
});

test("artifact-title-shape: a poisoned head title fails the registry read named, with no artifact-failed line", () => {
  const root = scratch();
  try {
    createArtifact(root, { profile: "sam", title: "Clean", kind: "markdown", content: "# clean" });
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonHeadTitle(root, bad.id, " padded");
    assert.throws(() => listArtifacts(root), /Artifact title is not a valid artifact title/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-title-shape: a poisoned head title fails the single read named and stops the update that would carry it forward", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonHeadTitle(root, bad.id, "");
    assert.throws(() => getArtifact(root, bad.id), /Artifact title is not a valid artifact title/);
    assert.throws(() => updateArtifact(root, bad.id, { profile: "sam", content: "# bad v2" }), /Artifact title is not a valid artifact title/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-title-shape: a poisoned version title stops the version read named", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionTitle(root, bad.id, "x".repeat(161));
    assert.throws(() => getArtifactVersion(root, bad.id, 1), /Artifact title is not a valid artifact title/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-title-shape: a poisoned version title stops the versions list named", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionTitle(root, bad.id, " ");
    assert.throws(() => listArtifactVersions(root, bad.id), /Artifact title is not a valid artifact title/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-title-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    const beta = createArtifact(root, { profile: "sam", title: "Beta", kind: "html", content: "<h1>Beta</h1>" });
    assert.deepEqual(listArtifacts(root, "sam").map(a => a.id).sort(), [alpha.id, beta.id].sort());
    assert.equal(getArtifact(root, alpha.id, "sam")?.title, "Alpha");
    assert.equal(getArtifactVersion(root, alpha.id, 1, "sam")?.title, "Alpha");
    assert.equal(listArtifactVersions(root, alpha.id, "sam")[0]?.title, "Alpha");
    const updated = updateArtifact(root, alpha.id, { profile: "sam", content: "# Alpha v2" });
    assert.equal(updated.title, "Alpha");
    assert.equal(updated.version, 2);
    assert.equal(getArtifactVersion(root, alpha.id, 2, "sam")?.title, "Alpha");
    const retitled = updateArtifact(root, beta.id, { profile: "sam", content: "<h1>Beta v2</h1>", title: "Beta Two" });
    assert.equal(retitled.title, "Beta Two");
    assert.equal(listArtifactVersions(root, beta.id, "sam").map(v => v.title).join(","), "Beta,Beta Two");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
