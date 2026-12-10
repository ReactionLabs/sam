import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertDoorSessionUpdatedAt, issueDoorKey, listDoors, peekSessionChat, readDoorStore, rotateSessionChat, sessionChat } from "./mini-door.js";
import { openDatabase } from "./sqlite.js";

// Door session updated_at grading (gap found 2026-12-07,
// hourly run 11:04 EST, proven in that run's research):
// rowToSession cast each stored row's JSON straight to
// DoorSession, so updated_at rode the central load()
// fold ungraded while updated_at IS the session
// record's freshness stamp (readDoorStore returns it
// raw; every writer stamps new Date().toISOString() by
// construction). Beside one clean control, a session
// stored with updated_at 42, "", null, true, {}, [],
// "not-a-date", or absent read back raw through
// readDoorStore and peekSessionChat still served the
// session's chat. The central load() fold and
// sessionChat's own direct read now grade every
// session through assertDoorSessionUpdatedAt (a string
// Date.parse reads to a finite time passes - the
// delivery queuedAt grade's shape: shape plus
// parseability, never a value ruling; anything else
// dies on "Door session updated_at is not a valid
// timestamp", shape only, never a value), the load
// grade running after the store touch closes, so a
// shape failure ledgers no door-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-door-session-updatedat-shape-"));
}

const SESSION = "session-1234567890";

function seedSession(root: string): void {
  issueDoorKey(root, "sam");
  let n = 0;
  const made = sessionChat(root, "sam", SESSION, () => "chat-" + (++n));
  assert.equal(made, "chat-1");
}

/** Rewrite the stored updated_at of the scratch root's
 *  one session through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. An undefined updated_at
 *  deletes the key, the absent-field shape. */
function rewriteUpdatedAt(root: string, updatedAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "mini-doors.db"));
  try {
    const row = db.prepare("SELECT k, data FROM mini_door_sessions").get() as { k: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (updatedAt === undefined) delete rec.updated_at; else rec.updated_at = updatedAt;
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

test("door-session-updatedat-shape: the grade dies named on every misshapen updated_at", () => {
  for (const bad of [42, "", "not-a-date", null, true, [], {}, undefined]) {
    assert.throws(
      () => assertDoorSessionUpdatedAt({ updated_at: bad } as never),
      /Door session updated_at is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-07T15:15:17.000Z", "2026-12-07"]) {
    assert.doesNotThrow(() => assertDoorSessionUpdatedAt({ updated_at: good } as never));
  }
});

test("door-session-updatedat-shape: a stored misshape no longer serves as the session's freshness stamp", () => {
  for (const bad of [42, true, {}, [], "not-a-date"]) {
    const root = scratch();
    try {
      seedSession(root);
      rewriteUpdatedAt(root, bad);
      assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session updated_at is not a valid timestamp/);
      assert.throws(() => readDoorStore(root), /Door session updated_at is not a valid timestamp/);
      assert.throws(() => listDoors(root), /Door session updated_at is not a valid timestamp/);
      assert.throws(() => rotateSessionChat(root, "sam", SESSION, () => "chat-2"), /Door session updated_at is not a valid timestamp/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-session-updatedat-shape: a stored empty or absent stamp dies named instead of reading as a real stamp", () => {
  for (const bad of ["", null, undefined]) {
    const root = scratch();
    try {
      seedSession(root);
      rewriteUpdatedAt(root, bad);
      assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session updated_at is not a valid timestamp/);
      assert.throws(() => readDoorStore(root), /Door session updated_at is not a valid timestamp/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("door-session-updatedat-shape: the sessionChat touch fails at its read instead of silently overwriting a misshape", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteUpdatedAt(root, 42);
    const before = storedSession(root);
    assert.throws(
      () => sessionChat(root, "sam", SESSION, () => "chat-2"),
      /Door session updated_at is not a valid timestamp/,
    );
    // The stored record is untouched by the refused touch.
    assert.deepEqual(storedSession(root), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-updatedat-shape: the refusal never carries the stored value", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteUpdatedAt(root, "not-a-date-987654321");
    assert.throws(
      () => peekSessionChat(root, "sam", SESSION),
      (error: unknown) => error instanceof Error
        && /Door session updated_at is not a valid timestamp/.test(error.message)
        && !error.message.includes("987654321"),
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-updatedat-shape: a shape failure ledgers no door-failed line", () => {
  const root = scratch();
  try {
    seedSession(root);
    rewriteUpdatedAt(root, 42);
    assert.throws(() => peekSessionChat(root, "sam", SESSION), /Door session updated_at is not a valid timestamp/);
    const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "door-failed" });
    assert.equal(lines.length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("door-session-updatedat-shape: clean sessions keep their standing reads", () => {
  const root = scratch();
  try {
    seedSession(root);
    const before = storedSession(root).updated_at;
    assert.equal(typeof before, "string");
    assert.ok(Number.isFinite(Date.parse(before as string)));
    assert.equal(peekSessionChat(root, "sam", SESSION), "chat-1");
    // The touch returns the same chat, creates nothing
    // new, and re-stamps updated_at with a fresh stamp.
    let calls = 0;
    assert.equal(sessionChat(root, "sam", SESSION, () => { calls += 1; return "chat-2"; }), "chat-1");
    assert.equal(calls, 0);
    const after = storedSession(root).updated_at;
    assert.equal(typeof after, "string");
    assert.ok(Number.isFinite(Date.parse(after as string)));
    assert.equal(rotateSessionChat(root, "sam", SESSION, () => "chat-9"), "chat-9");
    assert.equal(peekSessionChat(root, "sam", SESSION), "chat-9");
    assert.equal(listDoors(root)[0]!.sessions, 1);
    assert.equal(readDoorStore(root).sessions.length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
