import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { artifactShowProfileBlocker, createArtifact, findArtifactForShow, getArtifact, listArtifacts } from "./artifacts.js";

// The profile gate for the artifacts show door: the
// sibling doors on this census resolve a GIVEN profile
// through the profile registry's ONE source before
// reading (`artifacts list --profile` through
// artifactListBlocker, `artifacts create --profile` and
// `artifacts update --profile` through
// artifactProfileBlocker, on this very command group) -
// but `sam artifacts show <id> --profile <name>` passed
// the raw name into its registry read, so a REAL
// artifact id under a shape-valid phantom profile
// refused as "Unknown artifact" with the phantom's
// registry reading "none" (the refusal blamed the id
// for a profile that is no profile, byte-identical in
// shape to a registered profile that genuinely owns no
// such artifact) and a folded name died on the
// shape-only "Invalid artifact profile", naming no
// registry and offering no correction (live proof
// 2026-11-30: the live store's real id c1238b3a under
// --profile nosuchprofile printed "Unknown artifact ...
// Artifacts for profile \"nosuchprofile\": none",
// exactly the registered second-shift's answer for that
// id, while SAM and "Second Shift" died on the bare
// shape error). The door now resolves its --profile
// (default sam) FIRST through artifactShowProfileBlocker,
// inside findArtifactForShow, before the id is looked
// up at all. The store's writer set IS the profile
// registry alone (every creation door rides
// artifactProfileBlocker; the chat tool names its actor
// by construction), and profiles are never deleted, so
// no stored profile is phantomed out. getArtifact keeps
// its permissive contract for internal callers (the
// dashboard and the chat tool ride it).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-artifacts-show-profile-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function plant(root: string, profile: string, title: string) {
  return createArtifact(root, { profile, title, kind: "markdown", content: "# " + title });
}

test("artifacts show profile gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    assert.equal(artifactShowProfileBlocker(root, "sam"), null);
    register(root, "second-shift");
    assert.equal(artifactShowProfileBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts show profile gate: an unknown profile refuses through the registry's ONE source, even for a real artifact id", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const made = plant(root, "sam", "Core brief");
    const blocker = artifactShowProfileBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in artifacts show filter. Valid profiles: sam, second-shift");
    // The live-proof case: the id is real, the profile is not -
    // the refusal names the profile, never the id.
    assert.throws(() => findArtifactForShow(root, made.id, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts show profile gate: a folded profile is refused with the one fold correction, not the bare shape error", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const foldedWords = artifactShowProfileBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in artifacts show filter. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    const foldedCore = artifactShowProfileBlocker(root, "SAM");
    assert.equal(foldedCore, "Unknown profile \"SAM\" in artifacts show filter. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
    const made = plant(root, "sam", "Core brief");
    assert.throws(() => findArtifactForShow(root, made.id, "SAM"), new Error(foldedCore as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts show profile gate: an exact profile reads its own artifact back, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "Core brief");
    const theirs = plant(root, "second-shift", "Shift brief");
    const found = findArtifactForShow(root, theirs.id, "second-shift");
    assert.equal(found.title, "Shift brief");
    // A registered profile that owns no such artifact still gets
    // the id refusal - now provably about the id, not the profile.
    assert.throws(() => findArtifactForShow(root, theirs.id, "sam"), /Artifacts for profile "sam": /);
    assert.throws(() => findArtifactForShow(root, "deadbeef-0000", "second-shift"), new RegExp("Artifacts for profile \\\"second-shift\\\": " + theirs.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts show profile gate: a refused show creates no artifacts store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findArtifactForShow(root, "deadbeef-0000", "Second Shift"));
    assert.equal(existsSync(join(root, ".sam", "artifacts.db")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts show profile gate: getArtifact keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    const made = plant(root, "sam", "Core brief");
    assert.equal(getArtifact(root, made.id, "sam")!.content, "# Core brief");
    assert.equal(getArtifact(root, made.id, "nosuchprofile"), null);
    assert.equal(getArtifact(root, "deadbeef-0000", "sam"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts show profile gate: every stored profile stays readable - the writer set is the registry alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "Core brief");
    plant(root, "second-shift", "Shift brief");
    for (const summary of listArtifacts(root)) {
      assert.equal(artifactShowProfileBlocker(root, summary.profile), null);
      assert.equal(findArtifactForShow(root, summary.id, summary.profile).id, summary.id);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
