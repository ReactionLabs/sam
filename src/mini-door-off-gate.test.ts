import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnMini } from "./minis.js";
import { disableDoor, doorOffBlocker, findDoorToDisable, issueDoorKey, listDoors } from "./mini-door.js";

// The door-off gate for the minis door-off door: `sam
// minis door-off <name>` rode disableDoor alone and
// carried no description, so an unknown name - or a
// real mini's name typed folded ("SAM", "Second
// Shift") - silently returned {disabled:false} with
// exit 0, naming nothing, at the door that CLOSES a
// bearer-token web door: a door-off the owner believes
// landed leaves the door resolving, and a name with no
// door issued, and a door already disabled, all read
// exactly the same false. The registry for this door
// is the ISSUED doors alone - miniDoorBlocker's
// registry is door names (sam + the minis, door or no
// door), and a name with no door issued must not read
// as disablable. doorOffBlocker in mini-door.ts is now
// the ONE source over the issued doors for this door
// (an exact name carrying an enabled door reads no
// blocker; an already-disabled door refuses naming
// that state; a valid door name with no door issued
// refuses naming that; anything else refuses with the
// value echoed, the issued doors named as the
// registry - mini name and enabled/disabled state
// ONLY, never a key hash - and a fold correction when
// exactly one issued door's name matches folded for
// case and separators). The CLI door-off door now
// resolves through findDoorToDisable (throwing the
// blocker before anything is disabled) and disables
// by the resolved name; disableDoor keeps its boolean
// contract (false on a miss) for internal callers -
// the store seam stays permissive by design.

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "sam-door-off-gate-"));
  spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
  spawnMini(root, { name: "second-shift", person: "Second Shift", instructions: "Help the team." });
  issueDoorKey(root, "alex");
  issueDoorKey(root, "second-shift");
  disableDoor(root, "second-shift");
  return root;
}

function registry(root: string): string {
  return listDoors(root).map(d => d.mini + " (" + (d.enabled ? "enabled" : "disabled") + ")").join(", ");
}

test("door-off gate: an exact name with an enabled door reads no blocker and disables by the resolved name", () => {
  const root = scratch();
  try {
    assert.equal(doorOffBlocker(root, "alex"), null);
    const resolved = findDoorToDisable(root, "alex");
    assert.equal(resolved, "alex");
    assert.equal(disableDoor(root, resolved), true);
    assert.equal(listDoors(root).find(d => d.mini === "alex")!.enabled, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-off gate: a folded name is refused with the correction and the door stays enabled", () => {
  const root = scratch();
  try {
    const blocker = doorOffBlocker(root, "ALEX")!;
    assert.equal(
      blocker,
      "Unknown door \"ALEX\". Doors: " + registry(root) + ". Did you mean \"alex\"?",
    );
    assert.throws(() => findDoorToDisable(root, "ALEX"), (e: unknown) => e instanceof Error && e.message === blocker);
    assert.equal(listDoors(root).find(d => d.mini === "alex")!.enabled, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-off gate: an unknown name names the issued doors, no correction, and names no key hash", () => {
  const root = scratch();
  try {
    const blocker = doorOffBlocker(root, "ghost")!;
    assert.equal(blocker, "Unknown door \"ghost\". Doors: " + registry(root));
    assert.doesNotMatch(blocker, /[0-9a-f]{64}/);
    assert.equal(listDoors(root).filter(d => d.enabled).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-off gate: an already-disabled door refuses naming that state, distinct from a miss", () => {
  const root = scratch();
  try {
    const blocker = doorOffBlocker(root, "second-shift")!;
    assert.equal(blocker, "Door for \"second-shift\" is already disabled. Doors: " + registry(root));
    assert.throws(() => findDoorToDisable(root, "second-shift"), (e: unknown) => e instanceof Error && e.message === blocker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-off gate: a valid door name with no door issued refuses naming that, distinct from unknown", () => {
  const root = scratch();
  try {
    const blocker = doorOffBlocker(root, "sam")!;
    assert.equal(blocker, "No door issued for \"sam\" - nothing to disable. Doors: " + registry(root));
    assert.throws(() => findDoorToDisable(root, "sam"), (e: unknown) => e instanceof Error && e.message === blocker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-off gate: on an install with no doors issued every target refuses and the registry reads none issued", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-door-off-gate-empty-"));
  try {
    assert.equal(doorOffBlocker(root, "ghost"), "Unknown door \"ghost\". Doors: none issued");
    assert.equal(doorOffBlocker(root, "sam"), "No door issued for \"sam\" - nothing to disable. Doors: none issued");
    assert.deepEqual(listDoors(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-off gate: disableDoor keeps its boolean contract for internal callers", () => {
  const root = scratch();
  try {
    assert.equal(disableDoor(root, "ghost"), false);
    assert.equal(disableDoor(root, "second-shift"), false);
    assert.equal(disableDoor(root, "alex"), true);
    assert.equal(disableDoor(root, "alex"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
