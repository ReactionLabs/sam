import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorKeyVersion, disableDoor, doorForKey, doorHomeLink, doorModeForKey, issueDoorKey, listDoors, readDoorStore } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door keyVersion grading (gap found 2026-12-07, hourly
// run 09:04 EST, proven in that run's research): rowToDoor
// cast each stored row's JSON straight to Door, so
// keyVersion rode the fold ungraded while keyVersion IS
// the audit's record of which key generation a door
// carries, and its one consumer (listDoors, the P10
// audit) prints door.keyVersion ?? 1 raw. Beside clean
// controls, a door stored with keyVersion "2" (the
// string), "1", 42, 0, -1, 1.5, true, {}, or [] read back
// raw and the audit printed each verbatim - a version no
// writer ever wrote reported as the record's true
// generation - and the door's key still resolved for
// every misshape; keyVersion null read 1 only by the ??
// fold's accident, a corrupt record silently masquerading
// as a legacy v1 door. The central load() fold and
// disableDoor's own direct read now grade every door
// through assertDoorKeyVersion (undefined, the legacy
// pre-version shape that reads as version 1 by design,
// and a positive integer pass - 1 the legacy generation,
// 2 the current writer; anything else dies on "Door
// keyVersion is not a valid key version", shape only,
// never a value), after the store touch closes, so a
// shape failure ledgers no door-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-keyversion-shape-"));
}

/** Rewrite the stored keyVersion of the scratch root's
 *  one door through raw SQL, the shape a pre-grade record
 *  or a hand edit leaves. An undefined keyVersion deletes
 *  the key, the absent-field legacy shape. */
function rewriteKeyVersion(root: string, keyVersion: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT mini, data FROM mini_doors").get() as { mini: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (keyVersion === undefined) delete rec.keyVersion; else rec.keyVersion = keyVersion;
    db.prepare("UPDATE mini_doors SET data = ? WHERE mini = ?").run(JSON.stringify(rec), row.mini);
  } finally { db.close(); }
}

test("door-keyversion-shape: the grade dies named on every misshapen keyVersion", () => {
  for (const bad of ["2", "1", "", 0, -1, 1.5, null, true, [], {}, Number.NaN]) {
    assert.throws(
      () => assertDoorKeyVersion({ keyVersion: bad } as never),
      /Door keyVersion is not a valid key version/,
    );
  }
  // The grade polices the shape, not the set of versions
  // written so far: any positive integer passes, so a
  // future generation (3 and beyond) reads standing the
  // day a writer starts writing it.
  for (const good of [1, 2, 3, 42, undefined]) {
    assert.doesNotThrow(() => assertDoorKeyVersion({ keyVersion: good } as never));
  }
  assert.doesNotThrow(() => assertDoorKeyVersion({} as never));
});

test("door-keyversion-shape: a stored misshape no longer prints into the P10 audit as a real version", () => {
  for (const bad of ["2", 1.5, true, {}]) {
    const root = scratch();
    try {
      const key = issueDoorKey(root, "sam");
      rewriteKeyVersion(root, bad);
      assert.throws(() => listDoors(root), /Door keyVersion is not a valid key version/);
      assert.throws(() => doorForKey(root, key), /Door keyVersion is not a valid key version/);
      assert.throws(() => doorModeForKey(root, key), /Door keyVersion is not a valid key version/);
      assert.throws(() => doorHomeLink(root, key), /Door keyVersion is not a valid key version/);
      assert.throws(() => readDoorStore(root), /Door keyVersion is not a valid key version/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-keyversion-shape: a stored falsy misshape dies named instead of reading as a version by accident", () => {
  for (const bad of [0, null]) {
    const root = scratch();
    try {
      const key = issueDoorKey(root, "sam");
      rewriteKeyVersion(root, bad);
      assert.throws(() => listDoors(root), /Door keyVersion is not a valid key version/);
      assert.throws(() => doorForKey(root, key), /Door keyVersion is not a valid key version/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-keyversion-shape: an absent keyVersion keeps its legacy version 1 read", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteKeyVersion(root, undefined);
    assert.equal(listDoors(root)[0]!.keyVersion, 1);
    assert.equal(doorForKey(root, key), "sam");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyversion-shape: an explicit legacy version 1 keeps its standing read", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteKeyVersion(root, 1);
    assert.equal(listDoors(root)[0]!.keyVersion, 1);
    assert.equal(doorForKey(root, key), "sam");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyversion-shape: a future generation's positive integer keeps its standing read", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteKeyVersion(root, 3);
    assert.equal(listDoors(root)[0]!.keyVersion, 3);
    assert.equal(doorForKey(root, key), "sam");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyversion-shape: the refusal never carries the stored value", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteKeyVersion(root, "v987654321");
    assert.throws(
      () => doorForKey(root, key),
      (error: unknown) => error instanceof Error
        && /Door keyVersion is not a valid key version/.test(error.message)
        && !error.message.includes("987654321"),
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyversion-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteKeyVersion(root, "2");
    assert.throws(() => doorForKey(root, key), /Door keyVersion is not a valid key version/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyversion-shape: disableDoor fails at its read on a misshapen record instead of patching blind", () => {
  const root = scratch();
  try {
    issueDoorKey(root, "sam");
    rewriteKeyVersion(root, "2");
    assert.throws(() => disableDoor(root, "sam"), /Door keyVersion is not a valid key version/);
    // The stored record is untouched by the refused write.
    const db = openDatabase(join(root, ".sam", "mini-doors.db"));
    try {
      const row = db.prepare("SELECT data FROM mini_doors").get() as { data: string };
      const rec = JSON.parse(row.data) as Record<string, unknown>;
      assert.equal(rec.keyVersion, "2");
      assert.equal(rec.enabled, true);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyversion-shape: clean doors keep their standing reads", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam", { homeLink: true });
    assert.equal(doorForKey(root, key), "sam");
    assert.equal(doorModeForKey(root, key), "owner");
    assert.equal(doorHomeLink(root, key), true);
    assert.equal(listDoors(root)[0]!.keyVersion, 2);
    assert.equal(disableDoor(root, "sam"), true);
    assert.equal(doorForKey(root, key), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
