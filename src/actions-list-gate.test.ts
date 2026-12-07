import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { listActions, proposeAction } from "./actions.js";
import { actionsListActorBlocker, actionsView, findActionsForList } from "./cli-views.js";

// The read gate for the actions list door: the sibling
// filter doors on this census (activity --actor, episodes
// list, preferences list, loops list) resolve a GIVEN name
// through their registry's ONE source before reading, but
// `sam actions list --actor <name>` rode actionsView with
// a raw name, so an unknown or folded actor read as a
// silent empty list with exit 0 - byte-identical to a real
// profile that genuinely proposed nothing on the ONE gate.
// A folded typo ("DIP" for "dip") therefore read as that
// profile having proposed nothing, ever, at the door the
// owner uses to audit what a profile has put up for
// approval (live proof 2026-11-30: --actor DIP,
// nosuchprofile, and "Second Shift" all printed [] exit 0
// while exact dip holds 11 of the 25 stored actions).
// The door now resolves a GIVEN --actor FIRST through
// actionsListActorBlocker / findActionsForList, this
// door's names over actionProfileBlocker (the profile
// registry ONE source the actions propose door rides);
// no --actor still lists every action. Unlike the activity
// ledger, the actions store's writer set IS the profile
// registry alone, so no system actors join the valid set.
// listActions keeps its permissive contract for internal
// callers (chatView and turnActions name their actor/chat
// by construction, or not at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-actions-list-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

test("actions list gate: sam and a registered profile read no blocker, and no actor lists every card", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    proposeAction(root, { actor: "sam", kind: "note", title: "Core card", detail: "d" });
    proposeAction(root, { actor: "second-shift", kind: "note", title: "Shift card", detail: "d" });
    assert.equal(actionsListActorBlocker(root, "sam"), null);
    assert.equal(actionsListActorBlocker(root, "second-shift"), null);
    assert.equal(findActionsForList(root).length, 2);
    assert.equal(actionsView(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list gate: an unknown actor refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = actionsListActorBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in action detail. Valid profiles: sam, second-shift");
    assert.throws(() => findActionsForList(root, { actor: "nosuchprofile" }), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list gate: a folded actor is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const foldedWords = actionsListActorBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in action detail. Valid profiles: sam, dip, second-shift. Did you mean \"second-shift\"?");
    const foldedCase = actionsListActorBlocker(root, "DIP");
    assert.equal(foldedCase, "Unknown profile \"DIP\" in action detail. Valid profiles: sam, dip, second-shift. Did you mean \"dip\"?");
    assert.throws(() => findActionsForList(root, { actor: "DIP" }), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list gate: the ledger's system actors are not action actors", () => {
  const root = fresh();
  try {
    // The activity gate admits owner/operator because the
    // ledger's own seams write under them; the actions
    // store's cards are proposed by profiles alone, so the
    // same names refuse here - the census grades each
    // door's real writer set, not the last door's shape.
    assert.equal(actionsListActorBlocker(root, "owner"), "Unknown profile \"owner\" in action detail. Valid profiles: sam");
    assert.equal(actionsListActorBlocker(root, "operator"), "Unknown profile \"operator\" in action detail. Valid profiles: sam");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list gate: an actor's cards read back through the resolved door, scoped to that actor alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    proposeAction(root, { actor: "sam", kind: "note", title: "Core card", detail: "d" });
    const mine = proposeAction(root, { actor: "second-shift", kind: "note", title: "Shift card", detail: "d" });
    const scoped = findActionsForList(root, { actor: "second-shift" });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
    assert.equal(findActionsForList(root, { pending: true, actor: "second-shift" }).length, 1);
    // A registered profile with no cards reads a true empty list.
    register(root, "trading");
    assert.deepEqual(findActionsForList(root, { actor: "trading" }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list gate: a refused list creates no actions store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findActionsForList(root, { actor: "Second Shift" }));
    assert.equal(existsSync(join(root, ".sam", "actions.db")), false);
    assert.equal(existsSync(join(root, ".sam", "actions.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list gate: listActions keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    proposeAction(root, { actor: "trading", kind: "note", title: "Desk card", detail: "d" });
    assert.equal(listActions(root).filter(a => a.actor === "trading").length, 1);
    assert.deepEqual(listActions(root).filter(a => a.actor === "nosuchprofile"), []);
    assert.deepEqual(listActions(root).filter(a => a.actor === "Second Shift"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
