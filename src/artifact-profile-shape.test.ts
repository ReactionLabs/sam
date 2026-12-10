import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertArtifactProfile, createArtifact, getArtifact, getArtifactVersion,
  listArtifactVersions, listArtifacts, updateArtifact, type Artifact,
} from "./artifacts.js";

// Artifact profile grading (gap found 2026-12-10, hourly
// run 05:04 EST, proven in that run's research):
// rowToArtifact cast the stored profile straight to
// string, so profile rode the fold ungraded while
// profile IS the artifact's owner (listArtifacts filters
// and groups by it, getArtifact and the versions doors
// scope by it, updateArtifact's ownership check compares
// against it, and parseProvenance falls back to it).
// Beside one clean record, artifacts stored with profile
// "", " ", "SAM", "Sam", "1abc", "-abc", "a b",
// " padded", "padded ", or a 65-character name all read
// back raw through listArtifacts() (unfiltered),
// getArtifact(), and getArtifactVersion() unnamed. The
// fold now grades every head record through
// assertArtifactProfile beside assertArtifactId: a
// string equal to "sam" or matching
// ARTIFACT_PROFILE_PATTERN (createArtifact and
// updateArtifact, the only writers, both pass the
// profile through validateProfile, whose only stored
// shape that is), and the grade rides the store's
// validation exemption, so no artifact-failed line is
// ledgered for it. The grade is SHAPE only, never
// registry membership: a well-shaped profile that is no
// longer registered still reads back exactly, per the
// store's recorded permissive design. The stored value
// never enters the error. This is the artifacts registry
// grading series' second field, after id.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-artifact-profile-shape-"));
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

/** Re-own one stored artifact the way a pre-grade record
 *  or a hand edit of artifacts.db leaves it. */
function poisonProfile(root: string, id: string, profile: string): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.prepare("UPDATE artifacts SET profile=? WHERE id=?").run(profile, id);
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" }).length;
}

test("artifact-profile-shape: the grade dies named on every profile outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [42, "", " ", "SAM", "Sam", "1abc", "-abc", "a b", " padded", "padded ", "a".repeat(65), null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertArtifactProfile(record({ profile: bad as string })),
      /Artifact profile is not a valid artifact profile/,
    );
  }
  assert.doesNotThrow(() => assertArtifactProfile(record()));
  assert.doesNotThrow(() => assertArtifactProfile(record({ profile: "second-shift" })));
  assert.doesNotThrow(() => assertArtifactProfile(record({ profile: "a".repeat(64) })));
  assert.throws(
    () => assertArtifactProfile(record({ profile: "SECRETNAME" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SECRETNAME"),
  );
});

test("artifact-profile-shape: a poisoned profile fails the registry read named, with no artifact-failed line", () => {
  const root = scratch();
  try {
    createArtifact(root, { profile: "sam", title: "Clean", kind: "markdown", content: "# clean" });
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonProfile(root, bad.id, "SAM");
    assert.throws(() => listArtifacts(root), /Artifact profile is not a valid artifact profile/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-profile-shape: a poisoned profile fails the single read named instead of serving a deliverable under a broken owner", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonProfile(root, bad.id, "");
    assert.throws(() => getArtifact(root, bad.id), /Artifact profile is not a valid artifact profile/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-profile-shape: a poisoned profile stops the version read named", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonProfile(root, bad.id, "a b");
    assert.throws(() => getArtifactVersion(root, bad.id, 1), /Artifact profile is not a valid artifact profile/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-profile-shape: a poisoned profile stops the versions list named", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonProfile(root, bad.id, " padded");
    assert.throws(() => listArtifactVersions(root, bad.id), /Artifact profile is not a valid artifact profile/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-profile-shape: a clean registry reads back exactly and round-trips its writes, and a well-shaped unregistered profile still reads", () => {
  const root = scratch();
  try {
    const alpha = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    const beta = createArtifact(root, { profile: "sam", title: "Beta", kind: "html", content: "<h1>Beta</h1>" });
    assert.deepEqual(listArtifacts(root, "sam").map(a => a.id).sort(), [alpha.id, beta.id].sort());
    assert.equal(getArtifact(root, alpha.id, "sam")?.content, "# Alpha");
    assert.equal(getArtifactVersion(root, alpha.id, 1, "sam")?.profile, "sam");
    assert.equal(listArtifactVersions(root, alpha.id, "sam").length, 1);
    const updated = updateArtifact(root, alpha.id, { profile: "sam", content: "# Alpha v2" });
    assert.equal(updated.profile, "sam");
    assert.equal(updated.version, 2);
    poisonProfile(root, beta.id, "gone-agent");
    assert.equal(getArtifact(root, beta.id)?.profile, "gone-agent");
    assert.equal(listArtifacts(root).find(a => a.id === beta.id)?.profile, "gone-agent");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
