import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorMode, disableDoor, doorForKey, doorModeForKey, issueDoorKey, listDoors, readDoorStore } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door mode grading (gap found 2026-12-07, hourly run
// 06:04 EST, proven in that run's research): rowToDoor
// cast each stored row's JSON straight to Door, so mode
// rode the fold ungraded while mode IS the P12
// owner/visitor scoping switch, read strictly by its one
// live consumer (the dashboard tests
// doorModeForKey(...) === "visitor" to keep preference
// capture off visitor chats). Beside one clean control,
// a visitor door stored with mode "Visitor", "owners",
// 42, or true read back raw, failed the strict check,
// and served as an OWNER door. The central load() fold
// and disableDoor's own direct read now grade every door
// through assertDoorMode (absent passes as the legacy
// owner shape - records written before modes existed
// read as owner doors by design; "owner" and "visitor"
// pass; anything else dies on "Door mode is not a valid
// door mode", shape only, never a value), after the
// store touch closes, so a shape failure ledgers no
// door-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-mode-shape-"));
}

/** Rewrite the stored mode of the scratch root's one
 *  door through raw SQL, the shape a pre-grade record or
 *  a hand edit leaves. An undefined mode deletes the
 *  key, the legacy absent-field shape. */
function rewriteMode(root: string, mode: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT mini, data FROM mini_doors").get() as { mini: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (mode === undefined) delete rec.mode; else rec.mode = mode;
    db.prepare("UPDATE mini_doors SET data = ? WHERE mini = ?").run(JSON.stringify(rec), row.mini);
  } finally { db.close(); }
}

test("door-mode-shape: the grade dies named on every misshapen mode", () => {
  for (const bad of ["Visitor", "VISITOR", "owners", "visitor ", " owner", "", 42, 1, 0, null, true, false, [], {}]) {
    assert.throws(
      () => assertDoorMode({ mode: bad } as never),
      /Door mode is not a valid door mode/,
    );
  }
  for (const good of ["owner", "visitor", undefined]) {
    assert.doesNotThrow(() => assertDoorMode({ mode: good } as never));
  }
});

test("door-mode-shape: a stored folded 'Visitor' no longer serves as an owner door", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam", { visitor: true });
    rewriteMode(root, "Visitor");
    assert.throws(() => doorModeForKey(root, key), /Door mode is not a valid door mode/);
    assert.throws(() => doorForKey(root, key), /Door mode is not a valid door mode/);
    assert.throws(() => listDoors(root), /Door mode is not a valid door mode/);
    assert.throws(() => readDoorStore(root), /Door mode is not a valid door mode/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-mode-shape: every misshapen shape dies named at the read doors", () => {
  for (const bad of ["owners", "visitor ", 42, null, true]) {
    const root = scratch();
    try {
      const key = issueDoorKey(root, "sam", { visitor: true });
      rewriteMode(root, bad);
      assert.throws(() => doorModeForKey(root, key), /Door mode is not a valid door mode/);
      assert.throws(() => listDoors(root), /Door mode is not a valid door mode/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-mode-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam", { visitor: true });
    rewriteMode(root, "Visitor");
    assert.throws(() => doorModeForKey(root, key), /Door mode is not a valid door mode/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-mode-shape: disableDoor fails at its read on a misshapen record instead of patching blind", () => {
  const root = scratch();
  try {
    issueDoorKey(root, "sam", { visitor: true });
    rewriteMode(root, "Visitor");
    assert.throws(() => disableDoor(root, "sam"), /Door mode is not a valid door mode/);
    // The stored record is untouched by the refused write.
    const db = openDatabase(join(root, ".sam", "mini-doors.db"));
    try {
      const row = db.prepare("SELECT data FROM mini_doors").get() as { data: string };
      const rec = JSON.parse(row.data) as Record<string, unknown>;
      assert.equal(rec.mode, "Visitor");
      assert.equal(rec.enabled, true);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-mode-shape: clean owner, visitor, and legacy absent doors keep their standing reads", () => {
  const root = scratch();
  try {
    const visitorKey = issueDoorKey(root, "sam", { visitor: true });
    assert.equal(doorModeForKey(root, visitorKey), "visitor");
    assert.equal(listDoors(root)[0]?.mode, "visitor");
    // The legacy shape: no mode stored reads as an owner
    // door, the standing pre-mode read.
    rewriteMode(root, undefined);
    assert.equal(doorModeForKey(root, visitorKey), "owner");
    assert.equal(listDoors(root)[0]?.mode, "owner");
    assert.equal(doorForKey(root, visitorKey), "sam");
    assert.equal(disableDoor(root, "sam"), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const ownerRoot = scratch();
  try {
    const ownerKey = issueDoorKey(ownerRoot, "sam");
    assert.equal(doorModeForKey(ownerRoot, ownerKey), "owner");
    assert.equal(listDoors(ownerRoot)[0]?.mode, "owner");
  } finally { rmSync(ownerRoot, { recursive: true, force: true }); }
});
