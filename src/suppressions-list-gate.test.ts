import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { CaptureGuardStore, addSuppression, findSuppressionsForList, suppressionListProfileBlocker } from "./capture-guard.js";

// The read gate for the memory suppressions list door: the
// sibling memory doors resolve their profile arguments
// through the registry (suppress rides
// suppressionProfileBlocker, unsuppress rides
// findSuppression), but `sam memory suppressions
// --profile <name>` rode CaptureGuardStore.list with a raw
// name, so an unknown well-formed profile read as a silent
// empty list with exit 0 - byte-identical to a registered
// profile that genuinely holds no suppressions - and a
// folded profile read the same empty bytes, at the door
// the owner uses to audit which standing do-not-store
// instructions bind which profile. The door now resolves
// a GIVEN --profile FIRST through
// suppressionListProfileBlocker / findSuppressionsForList,
// over the SAME refusal source the suppress door rides
// (suppressionProfileRefusal; the suppress door's own
// refusal text is unchanged); no --profile still reads
// the standing unfiltered list. CaptureGuardStore.list
// keeps its permissive contract for internal callers
// (activeSuppressions, the MemoryStore backstop, and the
// revoke gate name their profile by construction, or not
// at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-suppressions-list-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function seed(root: string): void {
  addSuppression(root, { profile: "sam", needle: "harbor gate code", source: "cli" });
  addSuppression(root, { profile: "second-shift", needle: "purple waffle phrase", source: "cli" });
}

test("suppressions list gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    assert.equal(suppressionListProfileBlocker(root, "sam"), null);
    register(root, "second-shift");
    assert.equal(suppressionListProfileBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppressions list gate: an unknown profile names the registry with no correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(
      suppressionListProfileBlocker(root, "nosuchprofile"),
      "Unknown profile \"nosuchprofile\" in suppressions list filter. Valid profiles: sam, second-shift",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppressions list gate: a folded SAM corrects to sam", () => {
  const root = fresh();
  try {
    assert.equal(
      suppressionListProfileBlocker(root, "SAM"),
      "Unknown profile \"SAM\" in suppressions list filter. Valid profiles: sam. Did you mean \"sam\"?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppressions list gate: a folded Second Shift corrects to second-shift", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(
      suppressionListProfileBlocker(root, "Second Shift"),
      "Unknown profile \"Second Shift\" in suppressions list filter. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppressions list gate: a refused list creates no guard store and reads nothing", () => {
  const root = fresh();
  try {
    assert.throws(() => findSuppressionsForList(root, "nosuchprofile", false), /suppressions list filter/);
    assert.equal(existsSync(join(root, ".sam", "preferences.db")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppressions list gate: an exact profile reads back only its own suppressions", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    seed(root);
    const sam = findSuppressionsForList(root, "sam", false);
    assert.equal(sam.length, 1);
    assert.equal(sam[0].profile, "sam");
    const shifted = findSuppressionsForList(root, "second-shift", false);
    assert.equal(shifted.length, 1);
    assert.equal(shifted[0].profile, "second-shift");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppressions list gate: a registered profile with no suppressions reads a true empty list", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    seed(root);
    register(root, "trading");
    assert.deepEqual(findSuppressionsForList(root, "trading", false), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppressions list gate: no profile keeps the unfiltered list across profiles", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    seed(root);
    const all = findSuppressionsForList(root, undefined, false);
    assert.equal(all.length, 2);
    assert.deepEqual(all.map(s => s.profile).sort(), ["sam", "second-shift"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppressions list gate: CaptureGuardStore.list stays permissive for internal callers", () => {
  const root = fresh();
  try {
    seed(root);
    const guard = new CaptureGuardStore(root);
    try {
      assert.deepEqual(guard.list("nosuchprofile"), []);
      assert.equal(guard.list("sam").length, 1);
    } finally { guard.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
