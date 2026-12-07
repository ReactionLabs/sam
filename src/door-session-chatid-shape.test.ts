import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorSessionChatId, issueDoorKey, listDoors, peekSessionChat, readDoorStore, rotateSessionChat, sessionChat } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door session chatId grading (gap found 2026-12-07,
// hourly run 10:04 EST, proven in that run's research):
// rowToSession cast each stored row's JSON straight to
// DoorSession, so chatId rode both session read seams
// ungraded while chatId IS the session's binding to
// exactly one chat (peekSessionChat hands it to the
// dashboard history handler, sessionChat hands it to
// the message handler's runChatTurn, rotateSessionChat
// spreads the found record forward). Beside one clean
// control, a session stored with chatId 42, "", null,
// true, {}, or [] read back raw through peekSessionChat
// and readDoorStore, and the sessionChat touch on
// chatId 42 returned 42 and preserved the misshape.
// The central load() fold and sessionChat's own direct
// read now grade every session through
// assertDoorSessionChatId (a non-empty string that is
// its own trim passes - the generated-id writer shape;
// anything else dies on "Door session chatId is not a
// valid chat id", shape only, never a value), the load
// grade running after the store touch closes, so a
// shape failure ledgers no door-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-session-chatid-shape-"));
}

const SESSION = "session-1234567890";

function seedSession(root: string): void {
  issueDoorKey(root, "sam");
  let n = 0;
  const made = sessionChat(root, "sam", SESSION, () => "chat-" + (++n));
  assert.equal(made, "chat-1");
}

/** Rewrite the stored chatId of the scratch root's one
 *  session through raw SQL, the shape a pre-grade record
 *  or a hand edit leaves. An undefined chatId deletes
 *  the key, the absent-field shape. */
function rewriteChatId(root: string, chatId: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT k, data FROM mini_door_sessions").get() as { k: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (chatId === undefined) delete rec.chatId; else rec.chatId = chatId;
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

test("door-session-chatid-shape: the grade dies named on every misshapen chatId", () => {
  for (const bad of [42, "", "   ", " chat-1", "chat-1 ", null, true, [], {}, undefined]) {
    assert.throws(
      () => assertDoorSessionChatId({ chatId: bad } as never),
      /Door session chatId is not a valid chat id/,
    );
  }
  for (const good of ["chat-1", "f3bc434f-0000-4000-8000-000000000000"]) {
    assert.doesNotThrow(() => assertDoorSessionChatId({ chatId: good } as never));
  }
});

test("door-session-chatid-shape: a stored misshape no longer serves as the session's chat", () => {
  for (const bad of [42, true, {}, []]) {
    const root = scratch();
    try {
      seedSession(root);
      rewriteChatId(root, bad);
      assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session chatId is not a valid chat id/);
      assert.throws(() => readDoorStore(root), /Door session chatId is not a valid chat id/);
      assert.throws(() => listDoors(root), /Door session chatId is not a valid chat id/);
      assert.throws(() => rotateSessionChat(root, "sam", SESSION, () => "chat-2"), /Door session chatId is not a valid chat id/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-session-chatid-shape: a stored falsy misshape dies named instead of reading as no chat by accident", () => {
  for (const bad of ["", null, undefined]) {
    const root = scratch();
    try {
      seedSession(root);
      rewriteChatId(root, bad);
      assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session chatId is not a valid chat id/);
      assert.throws(() => readDoorStore(root), /Door session chatId is not a valid chat id/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-session-chatid-shape: the sessionChat touch fails at its read instead of returning and preserving a misshape", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteChatId(root, 42);
    const before = storedSession(root);
    assert.throws(
      () => sessionChat(root, "sam", SESSION, () => "chat-2"),
      /Door session chatId is not a valid chat id/,
    );
    // The stored record is untouched by the refused touch.
    assert.deepEqual(storedSession(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-chatid-shape: the refusal never carries the stored value", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteChatId(root, " chat-987654321");
    assert.throws(
      () => peekSessionChat(root, "sam", SESSION),
      (error: unknown) => error instanceof Error
        && /Door session chatId is not a valid chat id/.test(error.message)
        && !error.message.includes("987654321"),
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-chatid-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteChatId(root, 42);
    assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session chatId is not a valid chat id/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-chatid-shape: clean sessions keep their standing reads", () => {
  const root = scratch();
  try {
    seedSession(root);
    assert.equal(peekSessionChat(root, "sam", SESSION), "chat-1");
    // The touch returns the same chat and creates nothing new.
    let calls = 0;
    assert.equal(sessionChat(root, "sam", SESSION, () => { calls += 1; return "chat-2"; }), "chat-1");
    assert.equal(calls, 0);
    assert.equal(rotateSessionChat(root, "sam", SESSION, () => "chat-9"), "chat-9");
    assert.equal(peekSessionChat(root, "sam", SESSION), "chat-9");
    assert.equal(listDoors(root)[0]!.sessions, 1);
    assert.equal(peekSessionChat(root, "sam", "session-abcdefghij"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
