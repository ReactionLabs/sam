import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorHomeLink, disableDoor, doorForKey, doorHomeLink, doorModeForKey, issueDoorKey, listDoors, readDoorStore } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door homeLink grading (gap found 2026-12-07, hourly run
// 08:04 EST, proven in that run's research): rowToDoor
// cast each stored row's JSON straight to Door, so
// homeLink rode the fold ungraded while homeLink IS the
// switch that puts a "Main SAM" link in a door page's
// header, and its consumers read it by truthiness:
// doorHomeLink returns !!door.homeLink for the resolved
// key and listDoors prints !!door.homeLink into the P10
// audit. Beside one clean control, a door issued WITHOUT
// the home link stored with homeLink "false" (the
// string), "true", 42, 1, {}, or [] read back raw and
// doorHomeLink resolved TRUE for its real key - a door
// whose operator never granted the link serves the Main
// SAM link anyway, and the audit reports it granted. The
// central load() fold and disableDoor's own direct read
// now grade every door through assertDoorHomeLink
// (undefined, the legacy pre-flag shape that reads as no
// home link by design, and a real boolean pass; anything
// else dies on "Door homeLink is not a boolean", shape
// only, never a value), after the store touch closes, so
// a shape failure ledgers no door-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-homelink-shape-"));
}

/** Rewrite the stored homeLink of the scratch root's one
 *  door through raw SQL, the shape a pre-grade record or
 *  a hand edit leaves. An undefined homeLink deletes the
 *  key, the absent-field legacy shape. */
function rewriteHomeLink(root: string, homeLink: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT mini, data FROM mini_doors").get() as { mini: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (homeLink === undefined) delete rec.homeLink; else rec.homeLink = homeLink;
    db.prepare("UPDATE mini_doors SET data = ? WHERE mini = ?").run(JSON.stringify(rec), row.mini);
  } finally { db.close(); }
}

test("door-homelink-shape: the grade dies named on every misshapen homeLink", () => {
  for (const bad of ["false", "true", "", 42, 1, 0, null, [], {}]) {
    assert.throws(
      () => assertDoorHomeLink({ homeLink: bad } as never),
      /Door homeLink is not a boolean/,
    );
  }
  for (const good of [true, false, undefined]) {
    assert.doesNotThrow(() => assertDoorHomeLink({ homeLink: good } as never));
  }
  assert.doesNotThrow(() => assertDoorHomeLink({} as never));
});

test("door-homelink-shape: a stored truthy misshape no longer grants the Main SAM link", () => {
  for (const bad of ["false", "true", 42, 1, {}, []]) {
    const root = scratch();
    try {
      const key = issueDoorKey(root, "sam");
      rewriteHomeLink(root, bad);
      assert.throws(() => doorHomeLink(root, key), /Door homeLink is not a boolean/);
      assert.throws(() => doorForKey(root, key), /Door homeLink is not a boolean/);
      assert.throws(() => doorModeForKey(root, key), /Door homeLink is not a boolean/);
      assert.throws(() => listDoors(root), /Door homeLink is not a boolean/);
      assert.throws(() => readDoorStore(root), /Door homeLink is not a boolean/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-homelink-shape: a stored falsy misshape dies named instead of reading false by accident", () => {
  for (const bad of [0, null]) {
    const root = scratch();
    try {
      const key = issueDoorKey(root, "sam", { homeLink: true });
      rewriteHomeLink(root, bad);
      assert.throws(() => doorHomeLink(root, key), /Door homeLink is not a boolean/);
      assert.throws(() => listDoors(root), /Door homeLink is not a boolean/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-homelink-shape: an absent homeLink keeps its legacy no-link read", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteHomeLink(root, undefined);
    assert.equal(doorHomeLink(root, key), false);
    assert.equal(doorForKey(root, key), "sam");
    assert.equal(listDoors(root)[0]!.homeLink, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-homelink-shape: the refusal never carries the stored value", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteHomeLink(root, "false");
    assert.throws(
      () => doorHomeLink(root, key),
      (error: unknown) => error instanceof Error
        && /Door homeLink is not a boolean/.test(error.message)
        && !error.message.includes("false"),
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-homelink-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteHomeLink(root, 42);
    assert.throws(() => doorHomeLink(root, key), /Door homeLink is not a boolean/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-homelink-shape: disableDoor fails at its read on a misshapen record instead of patching blind", () => {
  const root = scratch();
  try {
    issueDoorKey(root, "sam");
    rewriteHomeLink(root, "false");
    assert.throws(() => disableDoor(root, "sam"), /Door homeLink is not a boolean/);
    // The stored record is untouched by the refused write.
    const db = openDatabase(join(root, ".sam", "mini-doors.db"));
    try {
      const row = db.prepare("SELECT data FROM mini_doors").get() as { data: string };
      const rec = JSON.parse(row.data) as Record<string, unknown>;
      assert.equal(rec.homeLink, "false");
      assert.equal(rec.enabled, true);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-homelink-shape: clean doors keep their standing reads", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam", { homeLink: true });
    assert.equal(doorForKey(root, key), "sam");
    assert.equal(doorModeForKey(root, key), "owner");
    assert.equal(doorHomeLink(root, key), true);
    assert.equal(listDoors(root)[0]!.homeLink, true);
    const plain = issueDoorKey(root, "sam");
    assert.equal(doorHomeLink(root, plain), false);
    assert.equal(listDoors(root)[0]!.homeLink, false);
    assert.equal(disableDoor(root, "sam"), true);
    assert.equal(doorForKey(root, plain), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
