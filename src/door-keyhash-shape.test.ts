import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorKeyHash, disableDoor, doorForKey, doorHomeLink, doorModeForKey, issueDoorKey, listDoors, readDoorStore } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door keyHash grading (gap found 2026-12-07, hourly run
// 07:04 EST, proven in that run's research): rowToDoor
// cast each stored row's JSON straight to Door, so
// keyHash rode the fold ungraded while keyHash IS the
// P10 bearer credential's stored half: the three key
// resolvers loop over EVERY door the fold returns and
// run Buffer.from(door.keyHash, "hex") against the
// presented key's hash. Beside one clean control, a
// door stored with keyHash 42, null, true, {}, or
// absent made doorForKey throw a raw TypeError out of
// Buffer.from - one misshapen record killing key
// resolution for every door on the install - and a
// door stored with keyHash "zzzz", "", or a truncated
// 32-hex string silently never matched, the real key
// holder's door reading exactly like a wrong key. The
// central load() fold and disableDoor's own direct
// read now grade every door through assertDoorKeyHash
// (a string of exactly 64 lowercase hex chars, the
// writer's sha256 digest shape, passes; anything else
// dies on "Door keyHash is not a valid key hash", shape
// only, never a value), after the store touch closes,
// so a shape failure ledgers no door-failed line of
// its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-keyhash-shape-"));
}

/** Rewrite the stored keyHash of the scratch root's one
 *  door through raw SQL, the shape a pre-grade record or
 *  a hand edit leaves. An undefined keyHash deletes the
 *  key, the absent-field shape. */
function rewriteKeyHash(root: string, keyHash: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT mini, data FROM mini_doors").get() as { mini: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (keyHash === undefined) delete rec.keyHash; else rec.keyHash = keyHash;
    db.prepare("UPDATE mini_doors SET data = ? WHERE mini = ?").run(JSON.stringify(rec), row.mini);
  } finally { db.close(); }
}

test("door-keyhash-shape: the grade dies named on every misshapen keyHash", () => {
  for (const bad of [42, 1, 0, null, true, false, [], {}, "", "zzzz", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), "ab cd".padEnd(64, "0")]) {
    assert.throws(
      () => assertDoorKeyHash({ keyHash: bad } as never),
      /Door keyHash is not a valid key hash/,
    );
  }
  assert.throws(
    () => assertDoorKeyHash({} as never),
    /Door keyHash is not a valid key hash/,
  );
  for (const good of ["a".repeat(64), "0123456789abcdef".repeat(4), "f".repeat(64)]) {
    assert.doesNotThrow(() => assertDoorKeyHash({ keyHash: good } as never));
  }
});

test("door-keyhash-shape: a stored non-string keyHash no longer kills resolution with a raw TypeError", () => {
  for (const bad of [42, null, true, {}, undefined]) {
    const root = scratch();
    try {
      const key = issueDoorKey(root, "sam");
      rewriteKeyHash(root, bad);
      assert.throws(() => doorForKey(root, key), /Door keyHash is not a valid key hash/);
      assert.throws(() => doorModeForKey(root, key), /Door keyHash is not a valid key hash/);
      assert.throws(() => doorHomeLink(root, key), /Door keyHash is not a valid key hash/);
      assert.throws(() => listDoors(root), /Door keyHash is not a valid key hash/);
      assert.throws(() => readDoorStore(root), /Door keyHash is not a valid key hash/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-keyhash-shape: a stored dead-string keyHash dies named instead of reading as a wrong key", () => {
  for (const bad of ["zzzz", "", "a".repeat(32)]) {
    const root = scratch();
    try {
      const key = issueDoorKey(root, "sam");
      rewriteKeyHash(root, bad);
      assert.throws(() => doorForKey(root, key), /Door keyHash is not a valid key hash/);
      assert.throws(() => listDoors(root), /Door keyHash is not a valid key hash/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-keyhash-shape: the refusal never carries the stored hash", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    const marker = "deadbeef".repeat(8);
    rewriteKeyHash(root, marker.toUpperCase());
    assert.throws(
      () => doorForKey(root, key),
      (error: unknown) => error instanceof Error
        && /Door keyHash is not a valid key hash/.test(error.message)
        && !error.message.includes(marker)
        && !error.message.includes(marker.toUpperCase()),
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyhash-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam");
    rewriteKeyHash(root, 42);
    assert.throws(() => doorForKey(root, key), /Door keyHash is not a valid key hash/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyhash-shape: disableDoor fails at its read on a misshapen record instead of patching blind", () => {
  const root = scratch();
  try {
    issueDoorKey(root, "sam");
    rewriteKeyHash(root, null);
    assert.throws(() => disableDoor(root, "sam"), /Door keyHash is not a valid key hash/);
    // The stored record is untouched by the refused write.
    const db = openDatabase(join(root, ".sam", "mini-doors.db"));
    try {
      const row = db.prepare("SELECT data FROM mini_doors").get() as { data: string };
      const rec = JSON.parse(row.data) as Record<string, unknown>;
      assert.equal(rec.keyHash, null);
      assert.equal(rec.enabled, true);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-keyhash-shape: clean doors keep their standing reads", () => {
  const root = scratch();
  try {
    const key = issueDoorKey(root, "sam", { homeLink: true });
    assert.equal(doorForKey(root, key), "sam");
    assert.equal(doorModeForKey(root, key), "owner");
    assert.equal(doorHomeLink(root, key), true);
    assert.equal(listDoors(root).length, 1);
    assert.equal(disableDoor(root, "sam"), true);
    assert.equal(doorForKey(root, key), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
