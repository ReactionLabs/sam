import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorSessionMini, issueDoorKey, listDoors, peekSessionChat, readDoorStore, rotateSessionChat, sessionChat } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door session mini grading (gap found 2026-12-07,
// hourly run 12:04 EST, proven in that run's research):
// rowToSession cast each stored row's JSON straight to
// DoorSession, so mini rode the central load() fold
// ungraded while mini IS the session record's owner
// binding (peekSessionChat and rotateSessionChat match
// s.mini against the door's mini name; listDoors counts
// a door's sessions by the same match; readDoorStore
// returns the record raw). Beside one clean control, a
// session stored with mini 42, "", " sam", null, true,
// {}, [], or absent read back raw through readDoorStore,
// peekSessionChat returned null for every misshape (the
// session silently orphaned - its person's next door
// visit mints a NEW chat and loses the standing binding,
// with no error anywhere), listDoors counted 0 sessions
// for the sam door, and the sessionChat touch returned
// the chat and rewrote updated_at with the misshapen
// mini preserved. (A stored mini of "SAM" also orphaned
// the session in the proof, but it is a well-shaped name
// for a different door, a value mismatch, not a shape
// misshape: the grade polices shape only, never registry
// membership, so it still reads, by design.) The
// central load() fold and sessionChat's own direct read
// now grade every session through assertDoorSessionMini
// (a non-empty string that is its own trim passes - the
// chatId grade's shape, the issued-name writer shape;
// anything else dies on "Door session mini is not a
// valid mini name", shape only, never a value - the
// grade polices the shape, never membership in the door
// registry), the load grade running after the store
// touch closes, so a shape failure ledgers no
// door-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-session-mini-shape-"));
}

const SESSION = "session-1234567890";

function seedSession(root: string): void {
  issueDoorKey(root, "sam");
  let n = 0;
  const made = sessionChat(root, "sam", SESSION, () => "chat-" + (++n));
  assert.equal(made, "chat-1");
}

/** Rewrite the stored mini of the scratch root's one
 *  session through raw SQL, the shape a pre-grade record
 *  or a hand edit leaves. An undefined mini deletes the
 *  key, the absent-field shape. The row's storage key is
 *  left alone, exactly as a corrupt record would leave
 *  it. */
function rewriteMini(root: string, mini: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT k, data FROM mini_door_sessions").get() as { k: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (mini === undefined) delete rec.mini; else rec.mini = mini;
    db.prepare("UPDATE mini_door_sessions SET data = ? WHERE k = ?").run(JSON.stringify(rec), row.k);
  } finally { db.close(); }
}

function storedSession(root: string): Record<string, unknown> {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT data FROM mini_door_sessions").get() as { data: string };
    return JSON.parse(row.data) as Record<string, unknown>;
  } finally { db.close(); }
}

test("door-session-mini-shape: the grade dies named on every misshapen mini", () => {
  for (const bad of [42, "", " sam", "sam ", null, true, [], {}, undefined]) {
    assert.throws(
      () => assertDoorSessionMini({ mini: bad } as never),
      /Door session mini is not a valid mini name/,
    );
  }
  for (const good of ["sam", "dip", "a-name-with-dashes"]) {
    assert.doesNotThrow(() => assertDoorSessionMini({ mini: good } as never));
  }
});

test("door-session-mini-shape: a stored misshape no longer silently orphans the session", () => {
  for (const bad of [42, true, {}, [], " sam"]) {
    const root = scratch();
    try {
      seedSession(root);
      rewriteMini(root, bad);
      assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session mini is not a valid mini name/);
      assert.throws(() => readDoorStore(root), /Door session mini is not a valid mini name/);
      assert.throws(() => listDoors(root), /Door session mini is not a valid mini name/);
      assert.throws(() => rotateSessionChat(root, "sam", SESSION, () => "chat-2"), /Door session mini is not a valid mini name/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-session-mini-shape: a stored empty or absent mini dies named instead of reading as an owner", () => {
  for (const bad of ["", null, undefined]) {
    const root = scratch();
    try {
      seedSession(root);
      rewriteMini(root, bad);
      assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session mini is not a valid mini name/);
      assert.throws(() => readDoorStore(root), /Door session mini is not a valid mini name/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-session-mini-shape: the sessionChat touch fails at its read instead of preserving a misshape", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteMini(root, 42);
    const before = storedSession(root);
    assert.throws(
      () => sessionChat(root, "sam", SESSION, () => "chat-2"),
      /Door session mini is not a valid mini name/,
    );
    // The stored record is untouched by the refused touch.
    assert.deepEqual(storedSession(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-mini-shape: the refusal never carries the stored value", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteMini(root, " sam-987654321");
    assert.throws(
      () => peekSessionChat(root, "sam", SESSION),
      (error: unknown) => error instanceof Error
        && /Door session mini is not a valid mini name/.test(error.message)
        && !error.message.includes("987654321"),
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-mini-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteMini(root, 42);
    assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session mini is not a valid mini name/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-mini-shape: clean sessions keep their standing reads", () => {
  const root = scratch();
  try {
    seedSession(root);
    assert.equal(storedSession(root).mini, "sam");
    assert.equal(peekSessionChat(root, "sam", SESSION), "chat-1");
    // The touch returns the same chat, creates nothing
    // new, and leaves the record's mini exactly as
    // written.
    let calls = 0;
    assert.equal(sessionChat(root, "sam", SESSION, () => { calls += 1; return "chat-2"; }), "chat-1");
    assert.equal(calls, 0);
    assert.equal(storedSession(root).mini, "sam");
    assert.equal(rotateSessionChat(root, "sam", SESSION, () => "chat-9"), "chat-9");
    assert.equal(peekSessionChat(root, "sam", SESSION), "chat-9");
    assert.equal(listDoors(root)[0]!.sessions, 1);
    assert.equal(readDoorStore(root).sessions.length, 1);
    assert.equal(readDoorStore(root).sessions[0]!.mini, "sam");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
