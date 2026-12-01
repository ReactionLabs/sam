import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { artifactShowBlocker, createArtifact, findArtifactForShow, getArtifact, listArtifacts } from "./artifacts.js";

// The artifact gate for the artifact show door:
// `sam artifacts show <id>` rode getArtifact directly
// with a raw id in the CLI door itself, so an unknown
// id - or a real artifact id typed folded (upper-case,
// or without its hyphens) - died on the bare "Artifact
// not found for profile X: <id>", naming the profile
// but no registry and offering no fold correction, at
// the door the owner uses to read back one durable
// deliverable with its content. The CLI door now
// resolves through artifactShowBlocker /
// findArtifactForShow (the ONE source over the named
// profile's artifact registry for this door, the
// blocker taking the registry list in the
// approvalInspectBlocker shape): an exact id under the
// named profile reads no blocker (show is a pure read);
// anything else refuses with the value echoed and the
// profile's artifacts named as the registry, each
// described ONLY by id, kind, and version (an
// artifact's title and content never enter a refusal),
// plus a fold correction when exactly one artifact id
// matches folded for case and separators. The registry
// is the NAMED profile's artifacts only - an artifact
// living under another profile is not in this door's
// registry and its existence never leaks into a
// refusal here. getArtifact keeps its null contract
// for internal callers - the seam stays as it is by
// design.

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-artifact-show-gate-")); }

test("artifact show gate: an exact id reads no blocker and resolves with its content", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Weekly brief", kind: "markdown", content: "the brief body" });
    assert.equal(artifactShowBlocker(listArtifacts(root, "sam"), made.id, "sam"), null);
    const found = findArtifactForShow(root, made.id, "sam");
    assert.equal(found.id, made.id);
    assert.equal(found.content, "the brief body");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact show gate: an unknown id refuses naming the registry, described by id, kind, and version only", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Secret Title", kind: "html", content: "secret content body" });
    const blocker = artifactShowBlocker(listArtifacts(root, "sam"), "deadbeef-0000", "sam");
    assert.equal(blocker, "Unknown artifact \"deadbeef-0000\" for profile \"sam\". Artifacts for profile \"sam\": " + made.id + " (kind \"html\", version 1)");
    assert.ok(!blocker!.includes("Secret Title"));
    assert.ok(!blocker!.includes("secret content body"));
    assert.throws(() => findArtifactForShow(root, "deadbeef-0000", "sam"), new Error(blocker!));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact show gate: a folded id refuses with the fold correction", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Weekly brief", kind: "markdown", content: "body" });
    const folded = made.id.toUpperCase();
    const blocker = artifactShowBlocker(listArtifacts(root, "sam"), folded, "sam");
    assert.equal(blocker, "Unknown artifact \"" + folded + "\" for profile \"sam\". Artifacts for profile \"sam\": " + made.id + " (kind \"markdown\", version 1). Did you mean \"" + made.id + "\"?");
    const unhyphenated = made.id.replace(/-/g, "");
    assert.ok(artifactShowBlocker(listArtifacts(root, "sam"), unhyphenated, "sam")!.endsWith("Did you mean \"" + made.id + "\"?"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact show gate: an empty registry reads none", () => {
  const root = fresh();
  try {
    assert.equal(
      artifactShowBlocker(listArtifacts(root, "sam"), "deadbeef-0000", "sam"),
      "Unknown artifact \"deadbeef-0000\" for profile \"sam\". Artifacts for profile \"sam\": none",
    );
    assert.throws(() => findArtifactForShow(root, "deadbeef-0000", "sam"), /Artifacts for profile "sam": none/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact show gate: another profile's artifact is not in this door's registry and never leaks into a refusal", () => {
  const root = fresh();
  try {
    // The show door's --profile resolves through the profile
    // registry (artifacts-show-profile-gate), so the owning
    // profile is a registered agent here, as every profile a
    // creation door can write is.
    const db = new ChatStore(root);
    try { db.createAgent("dip", "Test profile dip"); } finally { db.close(); }
    const theirs = createArtifact(root, { profile: "dip", title: "Dip Only Title", kind: "markdown", content: "dip only body" });
    const blocker = artifactShowBlocker(listArtifacts(root, "sam"), theirs.id, "sam");
    assert.equal(blocker, "Unknown artifact \"" + theirs.id + "\" for profile \"sam\". Artifacts for profile \"sam\": none");
    assert.ok(!blocker!.includes("Dip Only Title"));
    assert.throws(() => findArtifactForShow(root, theirs.id, "sam"), new Error(blocker!));
    // The owning profile's door resolves it exactly.
    assert.equal(findArtifactForShow(root, theirs.id, "dip").content, "dip only body");
    // getArtifact keeps its null contract for internal callers.
    assert.equal(getArtifact(root, theirs.id, "sam"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifact show gate: a non-string value refuses with the value echoed", () => {
  const root = fresh();
  try {
    const made = createArtifact(root, { profile: "sam", title: "Weekly brief", kind: "markdown", content: "body" });
    assert.equal(
      artifactShowBlocker(listArtifacts(root, "sam"), 42, "sam"),
      "Unknown artifact \"42\" for profile \"sam\". Artifacts for profile \"sam\": " + made.id + " (kind \"markdown\", version 1)",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});
