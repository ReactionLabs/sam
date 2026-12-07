import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorEnabled, disableDoor, doorEnabled, doorForKey, issueDoorKey, listDoors, readDoorStore } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door enabled grading (gap found 2026-12-07, hourly run
// 05:04 EST, proven in that run's research): rowToDoor
// cast each stored row's JSON straight to Door, so
// enabled rode the fold ungraded while enabled IS the
// door's on/off switch for a P10 bearer credential, and
// every consumer reads it by truthiness. Beside one
// clean control, a door stored with enabled "false"
// (the string) still resolved its key through
// doorForKey and read doorEnabled true, enabled 42 read
// the same, and enabled null / absent / 0 read back raw
// as disabled only by falsy accident. The central load()
// fold and disableDoor's own direct read now grade every
// door through assertDoorEnabled (a real boolean passes;
// anything else dies on "Door enabled is not a boolean",
// shape only, never a value), after the store touch
// closes, so a shape failure ledgers no door-failed line
// of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-enabled-shape-"));
}

/** Rewrite the stored enabled of the scratch root's one
 *  door through raw SQL, the shape a pre-grade record or
 *  a hand edit leaves. An undefined enabled deletes the
 *  key, the absent-field shape. */
function rewriteEnabled(root: string, enabled: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT mini, data FROM mini_doors").get() as { mini: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (enabled === undefined) delete rec.enabled; else rec.enabled = enabled;
    db.prepare("UPDATE mini_doors SET data = ? WHERE mini = ?").run(JSON.stringify(rec), row.mini);
  } finally { db.close(); }
}

test("door-enabled-shape: the grade dies named on every misshapen enabled", () => {
  for (const bad of ["false", "true", "", 42, 1, 0, null, undefined, [], {}]) {
    assert.throws(
      () => assertDoorEnabled({ enabled: bad } as never),
      /Door enabled is not a boolean/,
    );
  }
  for (const good of [true, false]) {
    assert.doesNotThrow(() => assertDoorEnabled({ enabled: good } as never));
  }
});

test("door-enabled-shape: a stored string 'false' no longer resolves the bearer key", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteEnabled(root, "false");
    assert.throws(() => doorForKey(root, key), /Door enabled is not a boolean/);
    assert.throws(() => doorEnabled(root, "sam"), /Door enabled is not a boolean/);
    assert.throws(() => listDoors(root), /Door enabled is not a boolean/);
    assert.throws(() => readDoorStore(root), /Door enabled is not a boolean/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-enabled-shape: every misshapen shape dies named at the read doors", () => {
  for (const bad of [42, 0, null, undefined, "yes"]) {
    const root = scratch();
    try {
      const key = issueDoorKey(root, "sam");
      rewriteEnabled(root, bad);
      assert.throws(() => doorForKey(root, key), /Door enabled is not a boolean/);
      assert.throws(() => listDoors(root), /Door enabled is not a boolean/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-enabled-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteEnabled(root, "false");
    assert.throws(() => doorForKey(root, key), /Door enabled is not a boolean/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-enabled-shape: disableDoor fails at its read on a misshapen record instead of patching blind", () => {
  const root = scratch();
  try {
    issueDoorKey(root, "sam");
    rewriteEnabled(root, "false");
    assert.throws(() => disableDoor(root, "sam"), /Door enabled is not a boolean/);
    // The stored record is untouched by the refused write.
    const db = openDatabase(join(root, ".sam", "mini-doors.db"));
    try {
      const row = db.prepare("SELECT data FROM mini_doors").get() as { data: string };
      assert.equal((JSON.parse(row.data) as Record<string, unknown>).enabled, "false");
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-enabled-shape: clean true and false doors keep their standing reads", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    assert.equal(doorForKey(root, key), "sam");
    assert.equal(doorEnabled(root, "sam"), true);
    assert.equal(listDoors(root)[0]?.enabled, true);
    assert.equal(disableDoor(root, "sam"), true);
    assert.equal(doorForKey(root, key), null);
    assert.equal(doorEnabled(root, "sam"), false);
    assert.equal(listDoors(root)[0]?.enabled, false);
    assert.equal(disableDoor(root, "sam"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
