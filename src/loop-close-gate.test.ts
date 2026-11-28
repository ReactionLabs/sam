import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeLoop, findLoopToClose, listLoops, loopCloseBlocker, openLoop } from "./loops.js";

// The close gate for the loops close door: `sam loops
// close <id>` rode closeLoop alone and carried no
// description, so an unknown id - or a real loop id
// typed folded (upper-case, or without its hyphens) -
// silently returned {closed: null} with exit 0, naming
// nothing, at the door that retires a SECOND ANSWERS
// watch: a close the owner believes landed leaves the
// loop open and still revisiting, and an already-closed
// loop read exactly the same null, so open, closed, and
// never-existed were indistinguishable. Loops carry no
// human name: the id IS the key, so loopCloseBlocker in
// loops.ts is the ONE source over the loop registry
// alone for this door (an exact open loop reads no
// blocker; an exact already-closed loop refuses naming
// that state; anything else refuses with the value
// echoed, the loops named as the registry - id, profile,
// and status ONLY, via describeLoop; a loop's question,
// answer, and watchFor are the owner's words and never
// enter a refusal - and a fold correction when exactly
// one loop id matches folded for case and separators).
// The CLI close door now resolves through
// findLoopToClose (throwing the blocker before anything
// is closed) and closes by the resolved id; closeLoop
// keeps its record-or-null contract (null on a miss)
// for internal callers - the store seam stays
// permissive by design.

function scratch(): { root: string; openId: string; closedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-loop-close-gate-"));
  const open = openLoop(root, { profile: "sam", question: "Is the stack still frozen?", watchFor: "the candidate count moves" });
  const closed = openLoop(root, { profile: "trading", question: "Did the paper book settle?", watchFor: "a settlement posts" });
  closeLoop(root, closed.id);
  return { root, openId: open.id, closedId: closed.id };
}

function registry(root: string): string {
  return listLoops(root).map(l => l.id + " (" + l.profile + ", " + l.status + ")").join(", ");
}

test("loop close gate: an exact open id reads no blocker and closes by the resolved id", () => {
  const { root, openId } = scratch();
  try {
    assert.equal(loopCloseBlocker(root, openId), null);
    const resolved = findLoopToClose(root, openId);
    assert.equal(resolved.id, openId);
    const closed = closeLoop(root, resolved.id);
    assert.equal(closed?.status, "closed");
    assert.equal(listLoops(root).find(l => l.id === openId)!.status, "closed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop close gate: a folded id is refused with the correction and the loop stays open", () => {
  const { root, openId } = scratch();
  try {
    const folded = openId.replace(/-/g, "").toUpperCase();
    const blocker = loopCloseBlocker(root, folded)!;
    assert.equal(
      blocker,
      "Unknown loop \"" + folded + "\". Loops: " + registry(root) + ". Did you mean \"" + openId + "\"?",
    );
    assert.throws(() => findLoopToClose(root, folded), (e: unknown) => e instanceof Error && e.message === blocker);
    assert.equal(listLoops(root).find(l => l.id === openId)!.status, "open");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop close gate: an unknown id names the registry, no correction, and no loop words", () => {
  const { root } = scratch();
  try {
    const blocker = loopCloseBlocker(root, "00000000-0000-0000-0000-000000000000")!;
    assert.equal(blocker, "Unknown loop \"00000000-0000-0000-0000-000000000000\". Loops: " + registry(root));
    assert.doesNotMatch(blocker, /frozen|settle|settlement|candidate count/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop close gate: an already-closed loop refuses naming that state, distinct from a miss", () => {
  const { root, closedId } = scratch();
  try {
    const blocker = loopCloseBlocker(root, closedId)!;
    assert.equal(blocker, "Loop \"" + closedId + "\" is already closed. Loops: " + registry(root));
    assert.throws(() => findLoopToClose(root, closedId), (e: unknown) => e instanceof Error && e.message === blocker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop close gate: a folded already-closed id corrects to the closed loop, never closes the open one", () => {
  const { root, openId, closedId } = scratch();
  try {
    const folded = closedId.toUpperCase();
    const blocker = loopCloseBlocker(root, folded)!;
    assert.match(blocker, new RegExp("Did you mean \"" + closedId + "\"\\?$"));
    assert.throws(() => findLoopToClose(root, folded));
    assert.equal(listLoops(root).find(l => l.id === openId)!.status, "open");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop close gate: on an install with no loops every target refuses and the registry reads none recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-loop-close-gate-empty-"));
  try {
    assert.equal(loopCloseBlocker(root, "anything"), "Unknown loop \"anything\". Loops: none recorded");
    assert.throws(() => findLoopToClose(root, "anything"));
    assert.deepEqual(listLoops(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop close gate: closeLoop keeps its record-or-null contract for internal callers", () => {
  const { root, openId, closedId } = scratch();
  try {
    assert.equal(closeLoop(root, "00000000-0000-0000-0000-000000000000"), null);
    assert.equal(closeLoop(root, closedId), null);
    assert.equal(closeLoop(root, openId)?.status, "closed");
    assert.equal(closeLoop(root, openId), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
