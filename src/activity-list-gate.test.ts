import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { readActivity, recordActivity } from "./activity.js";
import { activityActorBlocker, activityView, findActivityForView } from "./cli-views.js";

// The read gate for the activity door: the sibling filter
// doors on this census (episodes list, usage summary and
// context --actor, preferences list, loops list) resolve a
// GIVEN name through their registry's ONE source before
// reading, but `sam activity --actor <name>` rode
// readActivity with a raw name, so an unknown or folded
// actor read as a silent empty list with exit 0 -
// byte-identical to a real actor that genuinely did nothing
// in the window. A folded typo ("DIP" for "dip") therefore
// read as that profile having done nothing, ever, at the
// door the owner uses to answer "what did you do today".
// The door now resolves a GIVEN --actor FIRST through
// activityActorBlocker / findActivityForView; no --actor
// still reads every actor. The valid set is the profile
// registry PLUS the ledger's fixed system actors (owner,
// operator - code literals the ledger's own seams write
// under, never profiles), so a registry-only gate would
// have phantomed the owner's own acts out of the view.
// readActivity keeps its permissive contract for internal
// callers (the scorecards and folds name their actor by
// construction, or not at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-activity-list-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

test("activity gate: sam, a registered profile, and the system actors read no blocker, and no actor reads every line", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    recordActivity(root, "sam", "turn", "core answered");
    recordActivity(root, "second-shift", "turn", "shift answered");
    recordActivity(root, "owner", "contact", "owner act");
    recordActivity(root, "operator", "code-root", "operator act");
    assert.equal(activityActorBlocker(root, "sam"), null);
    assert.equal(activityActorBlocker(root, "second-shift"), null);
    assert.equal(activityActorBlocker(root, "owner"), null);
    assert.equal(activityActorBlocker(root, "operator"), null);
    assert.equal(findActivityForView(root).length, 4);
    assert.equal(activityView(root).length, 4);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("activity gate: an unknown actor refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = activityActorBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown actor \"nosuchprofile\" in activity filter. Valid actors: sam, second-shift, owner, operator");
    assert.throws(() => findActivityForView(root, { actor: "nosuchprofile" }), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("activity gate: a folded actor is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const foldedWords = activityActorBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown actor \"Second Shift\" in activity filter. Valid actors: sam, dip, second-shift, owner, operator. Did you mean \"second-shift\"?");
    const foldedCase = activityActorBlocker(root, "DIP");
    assert.equal(foldedCase, "Unknown actor \"DIP\" in activity filter. Valid actors: sam, dip, second-shift, owner, operator. Did you mean \"dip\"?");
    const foldedSystem = activityActorBlocker(root, "OWNER");
    assert.equal(foldedSystem, "Unknown actor \"OWNER\" in activity filter. Valid actors: sam, dip, second-shift, owner, operator. Did you mean \"owner\"?");
    assert.throws(() => findActivityForView(root, { actor: "DIP" }), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("activity gate: an actor's lines read back through the resolved door, scoped to that actor alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    recordActivity(root, "sam", "turn", "core answered");
    recordActivity(root, "second-shift", "turn", "shift answered");
    recordActivity(root, "owner", "contact", "owner act");
    const scoped = findActivityForView(root, { actor: "second-shift" });
    assert.equal(scoped.length, 1);
    assert.match(scoped[0].summary, /shift answered/);
    assert.equal(findActivityForView(root, { actor: "owner" }).length, 1);
    // A registered profile with no lines reads a true empty list.
    register(root, "trading");
    assert.deepEqual(findActivityForView(root, { actor: "trading" }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("activity gate: a refused view creates no ledger and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findActivityForView(root, { actor: "Second Shift" }));
    assert.equal(existsSync(join(root, ".sam", "activity.jsonl")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("activity gate: readActivity keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    recordActivity(root, "trading", "turn", "desk answered");
    assert.equal(readActivity(root, 20, { actor: "trading" }).length, 1);
    assert.deepEqual(readActivity(root, 20, { actor: "nosuchprofile" }), []);
    assert.deepEqual(readActivity(root, 20, { actor: "Second Shift" }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
