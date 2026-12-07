import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorSessionSession, issueDoorKey, listDoors, peekSessionChat, readDoorStore, rotateSessionChat, sessionChat } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door session session grading (gap found 2026-12-07,
// hourly run 13:04 EST, proven in that run's research):
// rowToSession cast each stored row's JSON straight to
// DoorSession, so session rode the central load() fold
// ungraded while session IS the session record's own
// lookup token (peekSessionChat and rotateSessionChat
// match s.session against the caller's token;
// sessionChat's row lookup rides the storage key and
// never consults the record's own session field;
// readDoorStore returns the record raw). Beside one
// clean control, a session stored with session 42, "",
// " sam", "short", null, true, {}, [], or absent read
// back raw through readDoorStore, peekSessionChat
// returned null for every misshape (the session
// silently orphaned - its person's next door visit
// mints a NEW chat and loses the standing binding, with
// no error anywhere), listDoors still counted the
// session for the sam door, and the sessionChat touch
// returned the chat and rewrote updated_at with the
// misshapen session preserved. The writers grade the
// shape by construction (the door page mints
// crypto.randomUUID() or the "s"+timestamp+hex
// fallback, and both entry seams enforce exactly
// /^[A-Za-z0-9-]{16,64}$/ on the token, so a stored
// token in any other shape can never be matched by any
// caller, ever). The central load() fold and
// sessionChat's own direct read now grade every
// session through assertDoorSessionSession (a string
// matching /^[A-Za-z0-9-]{16,64}$/ passes - the entry
// seams' own token shape, the writer shape; anything
// else dies on "Door session session is not a valid
// session id", shape only, never a value - the grade
// polices the shape, never which session a record
// belongs to), the load grade running after the store
// touch closes, so a shape failure ledgers no
// door-failed line of its own. With this grade the
// door store's session half is fully graded (chatId,
// updated_at, mini, session).
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-session-session-shape-"));
}

const SESSION = "session-1234567890";

function seedSession(root: string): void {
  issueDoorKey(root, "sam");
  let n = 0;
  const made = sessionChat(root, "sam", SESSION, () => "chat-" + (++n));
  assert.equal(made, "chat-1");
}

/** Rewrite the stored session of the scratch root's one
 *  session record through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. An undefined session
 *  deletes the key, the absent-field shape. The row's
 *  storage key is left alone, exactly as a corrupt
 *  record would leave it. */
function rewriteSession(root: string, session: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT k, data FROM mini_door_sessions").get() as { k: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (session === undefined) delete rec.session; else rec.session = session;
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

test("door-session-session-shape: the grade dies named on every misshapen session", () => {
  for (const bad of [42, "", " sam", "short", "a".repeat(65), "session_with_underscores_1", "has space 1234567890", null, true, [], {}, undefined]) {
    assert.throws(
      () => assertDoorSessionSession({ session: bad } as never),
      /Door session session is not a valid session id/,
    );
  }
  for (const good of [SESSION, "12345678-1234-1234-1234-123456789012", "a".repeat(16), "a".repeat(64)]) {
    assert.doesNotThrow(() => assertDoorSessionSession({ session: good } as never));
  }
});

test("door-session-session-shape: a stored misshape no longer silently orphans the session", () => {
  for (const bad of [42, true, {}, [], " sam"]) {
    const root = scratch();
    try {
      seedSession(root);
      rewriteSession(root, bad);
      assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session session is not a valid session id/);
      assert.throws(() => readDoorStore(root), /Door session session is not a valid session id/);
      assert.throws(() => listDoors(root), /Door session session is not a valid session id/);
      assert.throws(() => rotateSessionChat(root, "sam", SESSION, () => "chat-2"), /Door session session is not a valid session id/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-session-session-shape: a stored empty, short, or absent session dies named instead of reading as a binding", () => {
  for (const bad of ["", "short", null, undefined]) {
    const root = scratch();
    try {
      seedSession(root);
      rewriteSession(root, bad);
      assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session session is not a valid session id/);
      assert.throws(() => readDoorStore(root), /Door session session is not a valid session id/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-session-session-shape: the sessionChat touch fails at its read instead of preserving a misshape", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteSession(root, 42);
    const before = storedSession(root);
    assert.throws(
      () => sessionChat(root, "sam", SESSION, () => "chat-2"),
      /Door session session is not a valid session id/,
    );
    // The stored record is untouched by the refused touch.
    assert.deepEqual(storedSession(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-session-shape: the refusal never carries the stored value", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteSession(root, "bad session 987654321 with spaces");
    assert.throws(
      () => peekSessionChat(root, "sam", SESSION),
      (error: unknown) => error instanceof Error
        && /Door session session is not a valid session id/.test(error.message)
        && !error.message.includes("987654321"),
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-session-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteSession(root, 42);
    assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session session is not a valid session id/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-session-shape: clean sessions keep their standing reads", () => {
  const root = scratch();
  try {
    seedSession(root);
    assert.equal(storedSession(root).session, SESSION);
    assert.equal(peekSessionChat(root, "sam", SESSION), "chat-1");
    // The touch returns the same chat, creates nothing
    // new, and leaves the record's session exactly as
    // written.
    let calls = 0;
    assert.equal(sessionChat(root, "sam", SESSION, () => { calls += 1; return "chat-2"; }), "chat-1");
    assert.equal(calls, 0);
    assert.equal(storedSession(root).session, SESSION);
    assert.equal(rotateSessionChat(root, "sam", SESSION, () => "chat-9"), "chat-9");
    assert.equal(peekSessionChat(root, "sam", SESSION), "chat-9");
    assert.equal(listDoors(root)[0]!.sessions, 1);
    assert.equal(readDoorStore(root).sessions.length, 1);
    assert.equal(readDoorStore(root).sessions[0]!.session, SESSION);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
