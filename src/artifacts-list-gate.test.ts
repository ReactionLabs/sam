import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { artifactListBlocker, createArtifact, findArtifactsForList, listArtifacts } from "./artifacts.js";

// The read gate for the artifacts list door: the sibling
// doors on this census (deliveries list --profile, episodes
// list --profile, subagent list --profile) resolve a GIVEN
// name through their registry's ONE source before reading,
// and `artifacts create --profile` / `artifacts update
// --profile` on this very command group resolve the same
// value through artifactProfileBlocker - but `sam artifacts
// list --profile <name>` passed the raw name straight into
// listArtifacts, so a shape-valid phantom read as a silent
// empty list with exit 0 (byte-identical to a registered
// profile that genuinely owns no artifacts) and a folded
// name died on listArtifacts' shape-only "Invalid artifact
// profile", naming no registry and offering no correction
// (live proof 2026-11-30: the live store holds 2 artifacts,
// both under sam; --profile nosuchprofile printed [] exit
// 0, exactly like the registered second-shift, while SAM
// and "Second Shift" died on the bare shape error). The
// door now resolves its --profile (default sam) FIRST
// through artifactListBlocker / findArtifactsForList. The
// store's writer set IS the profile registry alone (every
// creation door rides artifactProfileBlocker; the chat
// tool names its actor by construction), and profiles are
// never deleted, so no stored profile is phantomed out.
// listArtifacts keeps its permissive contract for internal
// callers (the dashboard list route, the own-tools list,
// the status counts).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-artifacts-list-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function plant(root: string, profile: string, title: string): void {
  createArtifact(root, { profile, title, kind: "markdown", content: "# " + title });
}

test("artifacts list gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    assert.equal(artifactListBlocker(root, "sam"), null);
    register(root, "second-shift");
    assert.equal(artifactListBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts list gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = artifactListBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in artifacts list filter. Valid profiles: sam, second-shift");
    assert.throws(() => findArtifactsForList(root, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts list gate: a folded profile is refused with the one fold correction, not the bare shape error", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const foldedWords = artifactListBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in artifacts list filter. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    const foldedCore = artifactListBlocker(root, "SAM");
    assert.equal(foldedCore, "Unknown profile \"SAM\" in artifacts list filter. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
    assert.throws(() => findArtifactsForList(root, "SAM"), new Error(foldedCore as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts list gate: a profile's artifacts read back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "Core brief");
    plant(root, "second-shift", "Shift brief");
    const scoped = findArtifactsForList(root, "second-shift");
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].title, "Shift brief");
    assert.equal(findArtifactsForList(root, "sam").length, 1);
    // A registered profile with no artifacts reads a true empty list.
    register(root, "trading");
    assert.deepEqual(findArtifactsForList(root, "trading"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts list gate: a refused list creates no artifacts store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findArtifactsForList(root, "Second Shift"));
    assert.equal(existsSync(join(root, ".sam", "artifacts.db")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts list gate: listArtifacts keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    plant(root, "sam", "Core brief");
    assert.equal(listArtifacts(root, "sam").length, 1);
    assert.deepEqual(listArtifacts(root, "nosuchprofile"), []);
    assert.equal(listArtifacts(root).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("artifacts list gate: every stored profile stays readable - the writer set is the registry alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "Core brief");
    plant(root, "second-shift", "Shift brief");
    for (const summary of listArtifacts(root)) {
      assert.equal(artifactListBlocker(root, summary.profile), null);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
