import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertArtifactId, createArtifact, getArtifact, getArtifactVersion,
  listArtifacts, updateArtifact, type Artifact,
} from "./artifacts.js";

// Artifact id grading (gap found 2026-12-10, hourly run
// 04:04 EST, proven in that run's research): rowToArtifact
// cast the stored id straight to string, so id rode the
// fold ungraded while id IS the artifact's key
// (artifactPath builds the owner's stable dashboard path
// from it, getArtifact and the versions doors address by
// it, updateArtifact versions the record it names).
// Beside one clean record, artifacts stored with id "",
// " ", " padded", or "padded " (the versions row re-keyed
// with the head, the hand-edit shape) all read back raw
// through listArtifacts() and getArtifact() unnamed, and
// updateArtifact against the poisoned id succeeded and
// bumped its version. The fold now grades every head
// record through assertArtifactId beside no other grade
// yet: a string that is its own trim and at least one
// character (createArtifact, the only creation writer,
// stamps a randomUUID; updateArtifact never changes an
// id; the drafts / background / channels UUID-id
// precedent - the key's usable shape, not a strict UUID
// ruling), and the grade rides the store's validation
// exemption, so no artifact-failed line is ledgered for
// it. The stored value never enters the error. This
// opens the artifacts registry grading series at its
// first field, after the census that found artifacts
// the first zero-assert true registry remaining.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-artifact-id-shape-"));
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

/** Re-key one stored artifact the way a pre-grade record
 *  or a hand edit of artifacts.db leaves it (the head row
 *  and its versions row together, so the store's own join
 *  still finds the record; foreign keys are off only in
 *  this re-key connection, the shape a hand edit has). */
function poisonId(root: string, fromId: string, toId: string): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    db.pragma("foreign_keys = OFF");
    db.prepare("UPDATE artifacts SET id=? WHERE id=?").run(toId, fromId);
    db.prepare("UPDATE artifact_versions SET artifact_id=? WHERE artifact_id=?").run(toId, fromId);
  } finally { db.close(); }
}

function storedVersion(root: string, id: string): unknown {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    const row = db.prepare("SELECT current_version FROM artifacts WHERE id=?").get(id) as { current_version: unknown } | undefined;
    return row?.current_version;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" }).length;
}

test("artifact-id-shape: the grade dies named on every id outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [42, "", " ", " padded", "padded ", null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertArtifactId(record({ id: bad as string })),
      /Artifact id is not a valid artifact id/,
    );
  }
  assert.doesNotThrow(() => assertArtifactId(record()));
  assert.doesNotThrow(() => assertArtifactId(record({ id: "pre-grade-key" })));
  assert.throws(
    () => assertArtifactId(record({ id: " 987654 " })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("artifact-id-shape: a poisoned id fails the registry read named, with no artifact-failed line", () => {
  const root = scratch();
  try {
    createArtifact(root, { profile: "sam", title: "Clean", kind: "markdown", content: "# clean" });
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonId(root, bad.id, " padded");
    assert.throws(() => listArtifacts(root, "sam"), /Artifact id is not a valid artifact id/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedVersion(root, " padded"), 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-id-shape: a poisoned id fails the single read named instead of serving a deliverable under a broken key", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonId(root, bad.id, "");
    assert.throws(() => getArtifact(root, "", "sam"), /Artifact id is not a valid artifact id/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-id-shape: a poisoned id stops the version read named", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonId(root, bad.id, " ");
    assert.throws(() => getArtifactVersion(root, " ", 1, "sam"), /Artifact id is not a valid artifact id/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-id-shape: a poisoned id stops the update door named and versions nothing", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonId(root, bad.id, "padded ");
    assert.throws(() => updateArtifact(root, "padded ", { profile: "sam", content: "# bad v2" }), /Artifact id is not a valid artifact id/);
    assert.equal(storedVersion(root, "padded "), 1);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-id-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    const beta = createArtifact(root, { profile: "sam", title: "Beta", kind: "html", content: "<h1>Beta</h1>" });
    assert.deepEqual(listArtifacts(root, "sam").map(a => a.id).sort(), [alpha.id, beta.id].sort());
    assert.equal(getArtifact(root, alpha.id, "sam")?.content, "# Alpha");
    assert.equal(getArtifactVersion(root, alpha.id, 1, "sam")?.id, alpha.id);
    const updated = updateArtifact(root, alpha.id, { profile: "sam", content: "# Alpha v2" });
    assert.equal(updated.id, alpha.id);
    assert.equal(updated.version, 2);
    assert.equal(getArtifact(root, alpha.id, "sam")?.version, 2);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
