import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertArtifactProvenance, createArtifact, getArtifact, getArtifactVersion,
  listArtifactVersions, listArtifacts, updateArtifact,
  type Artifact, type ArtifactProvenance,
} from "./artifacts.js";

// Artifact provenance grading (gap found 2026-12-10,
// hourly run 11:04 EST, proven in that run's
// research): parseProvenance served the stored
// version-row created_by_json's profile unchecked
// when it was a string, so provenance rode the fold
// ungraded while provenance IS the artifact's
// attribution (the reading shell names the creating
// profile, chat, and job from it, artifactsForChat
// matches turns to deliverables by its chatId, and
// the dashboard library groups work by the profile
// it claims). Beside one clean record, version rows
// stored with provenance profile "", "SAM", " padded",
// or a 65-character name all read back raw through
// listArtifacts(), getArtifact(),
// getArtifactVersion(), and listArtifactVersions()
// unnamed, and updateArtifact against the "SAM"
// record succeeded; torn JSON and a numeric profile
// read back as the row's own profile, the recorded
// fallback behaving as designed. The folds now grade
// every served createdBy through
// assertArtifactProvenance beside assertArtifactId,
// assertArtifactProfile, assertArtifactTitle,
// assertArtifactVersion, assertArtifactCreatedAt,
// assertArtifactUpdatedAt, and assertArtifactContent:
// profile "sam" or the profile pattern, chatId /
// jobId null or a non-empty string, sources at most
// 20 cleaned entries (the writers' only stored
// shape: createArtifact and updateArtifact both
// store provenance() output), and the grade rides
// the store's validation exemption, so no
// artifact-failed line is ledgered for it. The
// stored provenance never enters the error. This is
// the artifacts registry grading series' eighth and
// last field, after id, profile, title, version,
// createdAt, updatedAt, and content.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-artifact-provenance-shape-"));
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

/** Re-key one stored artifact's version-row
 *  provenance the way a pre-grade record or a hand
 *  edit of artifacts.db leaves it. With a version
 *  given, only that version's row moves; otherwise
 *  every row. */
function poisonVersionProvenance(root: string, id: string, json: string, version?: number): void {
  const db = openDatabase(join(root, ".sam", "artifacts.db"));
  try {
    if (version === undefined) {
      db.prepare("UPDATE artifact_versions SET created_by_json=? WHERE artifact_id=?").run(json, id);
    } else {
      db.prepare("UPDATE artifact_versions SET created_by_json=? WHERE artifact_id=? AND version=?").run(json, id, version);
    }
  } finally { db.close(); }
}

function provenanceJson(over: Partial<ArtifactProvenance> = {}): string {
  return JSON.stringify({ profile: "sam", chatId: null, jobId: null, sources: [], ...over });
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "artifact-failed" }).length;
}

test("artifact-provenance-shape: the grade dies named on every provenance outside the writers' shape", () => {
  const badProvenances: unknown[] = [
    null, undefined, 42, "sam", [],
    { profile: "", chatId: null, jobId: null, sources: [] },
    { profile: " ", chatId: null, jobId: null, sources: [] },
    { profile: "SAM", chatId: null, jobId: null, sources: [] },
    { profile: "Sam", chatId: null, jobId: null, sources: [] },
    { profile: "1abc", chatId: null, jobId: null, sources: [] },
    { profile: "-abc", chatId: null, jobId: null, sources: [] },
    { profile: "a b", chatId: null, jobId: null, sources: [] },
    { profile: " padded", chatId: null, jobId: null, sources: [] },
    { profile: "padded ", chatId: null, jobId: null, sources: [] },
    { profile: "x".repeat(65), chatId: null, jobId: null, sources: [] },
    { profile: 42, chatId: null, jobId: null, sources: [] },
    { profile: "sam", chatId: "", jobId: null, sources: [] },
    { profile: "sam", chatId: 42, jobId: null, sources: [] },
    { profile: "sam", chatId: undefined, jobId: null, sources: [] },
    { profile: "sam", chatId: null, jobId: "", sources: [] },
    { profile: "sam", chatId: null, jobId: 42, sources: [] },
    { profile: "sam", chatId: null, jobId: null, sources: "junk" },
    { profile: "sam", chatId: null, jobId: null, sources: [null] },
    { profile: "sam", chatId: null, jobId: null, sources: [{ n: 0, kind: "web", descriptor: "x" }] },
    { profile: "sam", chatId: null, jobId: null, sources: [{ n: 1.5, kind: "web", descriptor: "x" }] },
    { profile: "sam", chatId: null, jobId: null, sources: [{ n: "1", kind: "web", descriptor: "x" }] },
    { profile: "sam", chatId: null, jobId: null, sources: [{ n: 1, kind: "nope", descriptor: "x" }] },
    { profile: "sam", chatId: null, jobId: null, sources: [{ n: 1, kind: "web", descriptor: "" }] },
    { profile: "sam", chatId: null, jobId: null, sources: [{ n: 1, kind: "web", descriptor: "x".repeat(181) }] },
    { profile: "sam", chatId: null, jobId: null, sources: Array.from({ length: 21 }, (_, i) => ({ n: i + 1, kind: "web", descriptor: "x" })) },
  ];
  for (const bad of badProvenances) {
    assert.throws(
      () => assertArtifactProvenance(record({ createdBy: bad as ArtifactProvenance })),
      /Artifact provenance is not valid artifact provenance/,
    );
  }
  assert.doesNotThrow(() => assertArtifactProvenance(record()));
  // Shape only, never registry membership: a
  // well-shaped unregistered profile still grades
  // clean, per the store's permissive design.
  assert.doesNotThrow(() => assertArtifactProvenance(record({
    createdBy: { profile: "second-shift", chatId: "chat-1", jobId: "job-1", sources: [{ n: 1, kind: "web", descriptor: "example" }] },
  })));
  assert.doesNotThrow(() => assertArtifactProvenance(record({
    createdBy: { profile: "sam", chatId: null, jobId: null, sources: Array.from({ length: 20 }, (_, i) => ({ n: i + 1, kind: "doc", descriptor: "x".repeat(180) })) },
  })));
});

test("artifact-provenance-shape: a poisoned current provenance fails the registry read named, with no artifact-failed line", () => {
  const root = scratch();
  try {
    createArtifact(root, { profile: "sam", title: "Clean", kind: "markdown", content: "# clean" });
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionProvenance(root, bad.id, provenanceJson({ profile: "SAM" }));
    assert.throws(() => listArtifacts(root), /Artifact provenance is not valid artifact provenance/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-provenance-shape: a poisoned current provenance fails the single read named and stops the update whose prior read serves it", () => {
  const root = scratch();
  try {
    const bad = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
    poisonVersionProvenance(root, bad.id, provenanceJson({ profile: "" }));
    assert.throws(() => getArtifact(root, bad.id), /Artifact provenance is not valid artifact provenance/);
    assert.throws(() => updateArtifact(root, bad.id, { profile: "sam", content: "# bad v2" }), /Artifact provenance is not valid artifact provenance/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-provenance-shape: a poisoned older version row stops the version read and the versions list named, while the head read stays clean", () => {
  const root = scratch();
  try {
    const a = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha" });
    updateArtifact(root, a.id, { profile: "sam", content: "# Alpha v2" });
    poisonVersionProvenance(root, a.id, provenanceJson({ profile: " padded" }), 1);
    assert.throws(() => getArtifactVersion(root, a.id, 1), /Artifact provenance is not valid artifact provenance/);
    assert.throws(() => listArtifactVersions(root, a.id), /Artifact provenance is not valid artifact provenance/);
    assert.equal(getArtifact(root, a.id)?.createdBy.profile, "sam");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-provenance-shape: every poisoned profile from the research list dies named on the single read", () => {
  for (const bad of ["", "SAM", " padded", "x".repeat(65)]) {
    const root = scratch();
    try {
      const a = createArtifact(root, { profile: "sam", title: "Bad", kind: "markdown", content: "# bad" });
      poisonVersionProvenance(root, a.id, provenanceJson({ profile: bad }));
      assert.throws(() => getArtifact(root, a.id), /Artifact provenance is not valid artifact provenance/);
      assert.equal(storeFailedLines(root), 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("artifact-provenance-shape: the torn-JSON fallback still serves the row's own profile, by design", () => {
  const root = scratch();
  try {
    const a = createArtifact(root, { profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha", chatId: "chat-1" });
    poisonVersionProvenance(root, a.id, "{torn");
    assert.deepEqual(getArtifact(root, a.id)?.createdBy, { profile: "sam", chatId: null, jobId: null, sources: [] });
    poisonVersionProvenance(root, a.id, JSON.stringify({ profile: 42, chatId: 7, jobId: "", sources: "junk" }));
    assert.deepEqual(getArtifact(root, a.id)?.createdBy, { profile: "sam", chatId: null, jobId: null, sources: [] });
    assert.deepEqual(listArtifactVersions(root, a.id)[0]?.createdBy, { profile: "sam", chatId: null, jobId: null, sources: [] });
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact-provenance-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = createArtifact(root, {
      profile: "sam", title: "Alpha", kind: "markdown", content: "# Alpha",
      chatId: "chat-1", jobId: "job-1", sources: [{ n: 1, kind: "web", descriptor: "example" }],
    });
    const beta = createArtifact(root, { profile: "sam", title: "Beta", kind: "html", content: "<h1>Beta</h1>" });
    assert.deepEqual(listArtifacts(root, "sam").map(a => a.id).sort(), [alpha.id, beta.id].sort());
    assert.deepEqual(getArtifact(root, alpha.id, "sam")?.createdBy, {
      profile: "sam", chatId: "chat-1", jobId: "job-1",
      sources: [{ n: 1, kind: "web", descriptor: "example" }],
    });
    const updated = updateArtifact(root, alpha.id, { profile: "sam", content: "# Alpha v2", chatId: "chat-2" });
    assert.deepEqual(updated.createdBy, { profile: "sam", chatId: "chat-2", jobId: null, sources: [] });
    assert.deepEqual(getArtifactVersion(root, alpha.id, 1, "sam")?.createdBy, {
      profile: "sam", chatId: "chat-1", jobId: "job-1",
      sources: [{ n: 1, kind: "web", descriptor: "example" }],
    });
    assert.deepEqual(listArtifactVersions(root, alpha.id, "sam").map(v => v.createdBy.chatId), ["chat-1", "chat-2"]);
    assert.deepEqual(getArtifact(root, beta.id, "sam")?.createdBy, { profile: "sam", chatId: null, jobId: null, sources: [] });
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
