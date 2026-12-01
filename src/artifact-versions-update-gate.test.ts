import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { artifactUpdateBlocker, artifactVersionsBlocker, createArtifact, findArtifactForUpdate, findArtifactForVersions, listArtifactVersions, listArtifacts, updateArtifact } from "./artifacts.js";

// The artifact gates for the artifact versions and
// update doors: `sam artifacts versions <id>` rode
// listArtifactVersions directly with a raw id in the
// CLI door itself, so an unknown id - or a real
// artifact id typed folded (upper-case, or without its
// hyphens) - printed an empty list and exited 0, a
// silent empty read (every artifact carries at least
// version 1, so an empty list is always a wrong id,
// never a true answer); and `sam artifacts update
// <id>` rode updateArtifact directly with a raw id, so
// the same wrong id died on the bare "Artifact not
// found: <id>", naming no profile and no registry and
// offering no fold correction - and the refusal landed
// inside the store seam, so a typo at the door wrote
// an artifact-failed ledger line and moved the
// failed-history scorecard, recording a store failure
// that never happened. The CLI doors now resolve
// through artifactVersionsBlocker /
// findArtifactForVersions and artifactUpdateBlocker /
// findArtifactForUpdate (the ONE source over the named
// profile's artifact registry for each door, the
// blocker taking the registry list in the
// artifactShowBlocker shape, the refusal text riding
// the one shared source across all three artifact
// doors): an exact id under the named profile reads
// no blocker; anything else refuses with the value
// echoed and the profile's artifacts named as the
// registry, each described ONLY by id, kind, and
// version (an artifact's title and content never
// enter a refusal), plus a fold correction when
// exactly one artifact id matches folded for case and
// separators. The registry is the NAMED profile's
// artifacts only - an artifact living under another
// profile is not in these doors' registry and its
// existence never leaks into a refusal here. The
// gates are resolution only: the doors ride the
// resolved canonical id into listArtifactVersions /
// updateArtifact, which keep their contracts for
// internal callers - and a refused update writes NO
// artifact-failed line, because the refusal happens
// at the door before the store seam is reached.

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-artifact-versions-update-gate-")); }

function ledger(root: string): string {
  const path = join(root, ".sam", "activity.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

test("artifact versions gate: an exact id reads no blocker and resolves, and its history lists", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Weekly brief", kind: "markdown", content: "v1 body" });
    updateArtifact(root, made.id, { profile: "sam", content: "v2 body" });
    assert.equal(artifactVersionsBlocker(listArtifacts(root, "sam"), made.id, "sam"), null);
    const resolved = findArtifactForVersions(root, made.id, "sam");
    assert.equal(resolved.id, made.id);
    assert.equal(resolved.version, 2);
    assert.deepEqual(listArtifactVersions(root, resolved.id, "sam").map(v => v.version), [1, 2]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact versions gate: an unknown id refuses naming the registry, described by id, kind, and version only", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Secret Title", kind: "html", content: "secret content body" });
    const blocker = artifactVersionsBlocker(listArtifacts(root, "sam"), "deadbeef-0000", "sam");
    assert.equal(blocker, "Unknown artifact \"deadbeef-0000\" for profile \"sam\". Artifacts for profile \"sam\": " + made.id + " (kind \"html\", version 1)");
    assert.ok(!blocker!.includes("Secret Title"));
    assert.ok(!blocker!.includes("secret content body"));
    assert.throws(() => findArtifactForVersions(root, "deadbeef-0000", "sam"), new Error(blocker!));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact versions gate: a folded id refuses with the fold correction", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Weekly brief", kind: "markdown", content: "body" });
    const folded = made.id.toUpperCase();
    const blocker = artifactVersionsBlocker(listArtifacts(root, "sam"), folded, "sam");
    assert.equal(blocker, "Unknown artifact \"" + folded + "\" for profile \"sam\". Artifacts for profile \"sam\": " + made.id + " (kind \"markdown\", version 1). Did you mean \"" + made.id + "\"?");
    const unhyphenated = made.id.replace(/-/g, "");
    assert.ok(artifactVersionsBlocker(listArtifacts(root, "sam"), unhyphenated, "sam")!.endsWith("Did you mean \"" + made.id + "\"?"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact versions gate: an empty registry reads none", () => {
  const root = fresh();
  try {
    assert.equal(
      artifactVersionsBlocker(listArtifacts(root, "sam"), "deadbeef-0000", "sam"),
      "Unknown artifact \"deadbeef-0000\" for profile \"sam\". Artifacts for profile \"sam\": none",
    );
    assert.throws(() => findArtifactForVersions(root, "deadbeef-0000", "sam"), /Artifacts for profile "sam": none/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact versions gate: another profile's artifact is not in this door's registry and never leaks into a refusal", () => {
  const root = fresh();
  try {
    // dip is a registered agent here, as every profile a
    // creation door can write is registered (the versions
    // door now resolves its --profile through the registry).
    const db = new ChatStore(root);
    try { db.createAgent("dip", "Test profile dip"); } finally { db.close(); }
    const theirs = createArtifact(root, { profile: "dip", title: "Dip Only Title", kind: "markdown", content: "dip only body" });
    const blocker = artifactVersionsBlocker(listArtifacts(root, "sam"), theirs.id, "sam");
    assert.equal(blocker, "Unknown artifact \"" + theirs.id + "\" for profile \"sam\". Artifacts for profile \"sam\": none");
    assert.ok(!blocker!.includes("Dip Only Title"));
    assert.throws(() => findArtifactForVersions(root, theirs.id, "sam"), new Error(blocker!));
    // The owning profile's door resolves it exactly.
    assert.equal(findArtifactForVersions(root, theirs.id, "dip").id, theirs.id);
    // listArtifactVersions keeps its empty contract for internal callers.
    assert.deepEqual(listArtifactVersions(root, theirs.id, "sam"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact update gate: an exact id reads no blocker and resolves, and the update rides the canonical id", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Weekly brief", kind: "markdown", content: "v1 body" });
    assert.equal(artifactUpdateBlocker(listArtifacts(root, "sam"), made.id, "sam"), null);
    const resolved = findArtifactForUpdate(root, made.id, "sam");
    const updated = updateArtifact(root, resolved.id, { profile: "sam", content: "v2 body" });
    assert.equal(updated.version, 2);
    assert.equal(updated.content, "v2 body");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact update gate: an unknown id refuses naming the registry and writes no artifact-failed line", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Secret Title", kind: "html", content: "secret content body" });
    const blocker = artifactUpdateBlocker(listArtifacts(root, "sam"), "deadbeef-0000", "sam");
    assert.equal(blocker, "Unknown artifact \"deadbeef-0000\" for profile \"sam\". Artifacts for profile \"sam\": " + made.id + " (kind \"html\", version 1)");
    assert.ok(!blocker!.includes("Secret Title"));
    assert.ok(!blocker!.includes("secret content body"));
    assert.throws(() => findArtifactForUpdate(root, "deadbeef-0000", "sam"), new Error(blocker!));
    // The refusal happened at the door, before the store seam:
    // no artifact-failed line records a failure that never happened.
    assert.ok(!ledger(root).includes("artifact-failed"));
    // updateArtifact keeps its bare contract for internal callers.
    assert.throws(() => updateArtifact(root, "deadbeef-0000", { profile: "sam", content: "x" }), /Artifact not found: deadbeef-0000/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact update gate: a folded id refuses with the fold correction", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Weekly brief", kind: "markdown", content: "body" });
    const folded = made.id.toUpperCase();
    const blocker = artifactUpdateBlocker(listArtifacts(root, "sam"), folded, "sam");
    assert.equal(blocker, "Unknown artifact \"" + folded + "\" for profile \"sam\". Artifacts for profile \"sam\": " + made.id + " (kind \"markdown\", version 1). Did you mean \"" + made.id + "\"?");
    const unhyphenated = made.id.replace(/-/g, "");
    assert.ok(artifactUpdateBlocker(listArtifacts(root, "sam"), unhyphenated, "sam")!.endsWith("Did you mean \"" + made.id + "\"?"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact update gate: another profile's artifact is not in this door's registry and never leaks into a refusal", () => {
  const root = fresh();
  try {
    const theirs = createArtifact(root, { profile: "dip", title: "Dip Only Title", kind: "markdown", content: "dip only body" });
    const blocker = artifactUpdateBlocker(listArtifacts(root, "sam"), theirs.id, "sam");
    assert.equal(blocker, "Unknown artifact \"" + theirs.id + "\" for profile \"sam\". Artifacts for profile \"sam\": none");
    assert.ok(!blocker!.includes("Dip Only Title"));
    assert.throws(() => findArtifactForUpdate(root, theirs.id, "sam"), new Error(blocker!));
    assert.ok(!ledger(root).includes("artifact-failed"));
    // The owning profile's door resolves it exactly.
    assert.equal(findArtifactForUpdate(root, theirs.id, "dip").id, theirs.id);
    // updateArtifact keeps its belongs-to refusal for internal callers.
    assert.throws(() => updateArtifact(root, theirs.id, { profile: "sam", content: "x" }), /belongs to profile dip, not sam/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact versions and update gates: a non-string value refuses with the value echoed", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Weekly brief", kind: "markdown", content: "body" });
    const expected = "Unknown artifact \"42\" for profile \"sam\". Artifacts for profile \"sam\": " + made.id + " (kind \"markdown\", version 1)";
    assert.equal(artifactVersionsBlocker(listArtifacts(root, "sam"), 42, "sam"), expected);
    assert.equal(artifactUpdateBlocker(listArtifacts(root, "sam"), 42, "sam"), expected);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
