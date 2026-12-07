import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { findLoopsForList, listLoops, loopListBlocker, loopProfileBlocker, openLoop } from "./loops.js";

// The read gate for the loops list door: the open
// door on this registry reads it through
// loopProfileBlocker, the ONE source, and the close
// door resolves its id through findLoopToClose, but
// `sam loops list --profile <name>` rode listLoops
// with a raw name, so an unknown or folded profile
// read as a silent empty list with exit 0 -
// byte-identical to a registered profile that
// genuinely holds no open loops. A folded typo
// ("DIP" for "dip") therefore read as that profile
// carrying no open loops at all while the real
// profile's loops were never what was read. The
// door now resolves a GIVEN --profile FIRST through
// loopListBlocker / findLoopsForList, this door's
// names over loopProfileBlocker; no --profile still
// lists every profile. listLoops keeps its
// permissive contract for internal callers (recall,
// dueLoops, and the dashboard status name their
// profile by construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-loop-list-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

test("loop list gate: sam and a registered profile read no blocker, and no profile lists every profile's loops", () => {
  const root = fresh();
  try {
    openLoop(root, { profile: "sam", question: "Did it ship?", watchFor: "the release" });
    register(root, "second-shift");
    openLoop(root, { profile: "second-shift", question: "Did they reply?", watchFor: "the reply" });
    assert.equal(loopListBlocker(root, "sam"), null);
    assert.equal(loopListBlocker(root, "second-shift"), null);
    assert.equal(findLoopsForList(root, "sam", "open").length, 1);
    assert.equal(findLoopsForList(root, undefined, "open").length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop list gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = loopListBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in loop detail. Valid profiles: sam, second-shift");
    assert.equal(blocker, loopProfileBlocker(root, "nosuchprofile"));
    assert.throws(() => findLoopsForList(root, "nosuchprofile", "open"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop list gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = loopListBlocker(root, "Second Shift");
    assert.equal(blocker, "Unknown profile \"Second Shift\" in loop detail. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.throws(() => findLoopsForList(root, "Second Shift", "open"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop list gate: a profile's loops read back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    openLoop(root, { profile: "sam", question: "Did it ship?", watchFor: "the release" });
    openLoop(root, { profile: "second-shift", question: "Did they reply?", watchFor: "the reply" });
    const rows = findLoopsForList(root, "second-shift", "open");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].profile, "second-shift");
    assert.equal(rows[0].question, "Did they reply?");
    assert.deepEqual(findLoopsForList(root, "sam", "open").map(r => r.question), ["Did it ship?"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop list gate: a refused read creates no store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findLoopsForList(root, "Second Shift", "open"));
    assert.equal(existsSync(join(root, ".sam", "loops.db")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop list gate: listLoops keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    openLoop(root, { profile: "trading", question: "Did it move?", watchFor: "the price" });
    assert.equal(listLoops(root, { profile: "trading" }).length, 1);
    assert.deepEqual(listLoops(root, { profile: "nosuchprofile" }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
