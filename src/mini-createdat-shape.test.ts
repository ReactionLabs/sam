import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertMiniCreatedAt, findMini, minis, removeMini, spawnMini, updateMini, type Mini } from "./minis.js";
import { openDatabase } from "./sqlite.js";

// Mini created_at grading (gap found 2026-12-07, hourly
// run 15:04 EST, proven in that run's research): rowToMini
// cast each stored row's JSON straight to Mini, so
// created_at rode the fold ungraded while created_at IS
// the mini record's creation stamp - the status payload
// spreads the whole record into the dashboard status
// JSON, so the stamp is served raw as the record's true
// creation time. Beside one clean control, minis stored
// with created_at 42, "", "not-a-date", null, true, {},
// [], and an absent created_at read back raw through
// minis() and findMini (a stored 42 parses through
// Date.parse to the year 2042, every other misshape to
// NaN), and updateMini rewrote the record with the
// misshapen stamp preserved. The readers now grade every
// record they return beside the name, person, and id
// grades (the door session updated_at grade's shape: a
// string Date.parse reads to a finite time passes -
// shape plus parseability, never a value ruling), after
// both doors' store-touch try closes, so a shape failure
// ledgers no mini-store-failed line of its own. This is
// the minis registry's fourth graded field and closes
// that registry's grading series.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-mini-createdat-shape-"));
}

function miniRow(over: Record<string, unknown> = {}): Mini {
  return {
    id: "11111111-2222-4333-8444-555555555555", name: "alex",
    person: "Alex", created_at: "2026-12-07T00:00:00.000Z", ...over,
  } as Mini;
}

/** Rewrite the stored created_at of the scratch root's
 *  one mini through raw SQL, the shape a pre-grade record
 *  or a hand edit leaves. An undefined value deletes the
 *  key, the absent-field shape. */
function rewriteCreatedAt(root: string, value: unknown): void {
  const db = openDatabase(join(root, ".sam", "minis.db"));
  try {
    const row = db.prepare("SELECT id, data FROM minis").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (value === undefined) delete rec.created_at; else rec.created_at = value;
    db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("mini-createdat-shape: the grade dies named on every misshapen created_at", () => {
  for (const bad of [42, 0, "", "not-a-date", "2026-13-45T99:99:99Z", null, undefined, true, ["2026-12-07T00:00:00.000Z"], { at: 1 }]) {
    assert.throws(
      () => assertMiniCreatedAt(miniRow({ created_at: bad })),
      /Mini created_at is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-07T00:00:00.000Z", "2026-11-09T03:06:19.558Z", "2026-11-09", "2026-11-16T12:48:29.369Z"]) {
    assert.doesNotThrow(() => assertMiniCreatedAt(miniRow({ created_at: good })));
  }
});

test("mini-createdat-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertMiniCreatedAt(miniRow({ created_at: "secret-stamp-value" })),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-stamp-value"),
  );
});

test("mini-createdat-shape: misshapen rows die named at both read doors and ledger no mini-store-failed line of their own", () => {
  const root = scratch();
  try {
    const mini = spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    for (const bad of [42, "", "not-a-date", null, undefined]) {
      rewriteCreatedAt(root, bad);
      assert.throws(() => minis(root), /Mini created_at is not a valid timestamp/);
      assert.throws(() => updateMini(root, mini.id, { person: "Zed" }), /Mini created_at is not a valid timestamp/);
      assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-createdat-shape: acts that ride the registry read die named instead of acting on a misshapen record blind", () => {
  const root = scratch();
  try {
    spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    rewriteCreatedAt(root, 42);
    assert.throws(() => findMini(root, "alex"), /Mini created_at is not a valid timestamp/);
    assert.throws(() => removeMini(root, "alex"), /Mini created_at is not a valid timestamp/);
    assert.throws(() => spawnMini(root, { name: "kay", person: "Kay", instructions: "Help Kay." }), /Mini created_at is not a valid timestamp/);
    assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-createdat-shape: the name, person, and id grades still fire first on a record misshapen in several fields", () => {
  const root = scratch();
  try {
    spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    const db = openDatabase(join(root, ".sam", "minis.db"));
    try {
      const row = db.prepare("SELECT id, data FROM minis").get() as { id: string; data: string };
      const rec = JSON.parse(row.data) as Record<string, unknown>;
      rec.name = "SAM"; rec.person = 42; rec.id = 42; rec.created_at = 42;
      db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
      assert.throws(() => minis(root), /Mini name is not a valid mini name/);
      rec.name = "alex";
      db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
      assert.throws(() => minis(root), /Mini person is not a valid mini person/);
      rec.person = "Alex";
      db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
      assert.throws(() => minis(root), /Mini id is not a valid mini id/);
      rec.id = row.id;
      db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
      assert.throws(() => minis(root), /Mini created_at is not a valid timestamp/);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-createdat-shape: a parseable stamp in a non-ISO form still reads, and clean minis read, resolve, update, and remove back exactly", () => {
  const root = scratch();
  try {
    assert.deepEqual(minis(root), []);
    const mini = spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    spawnMini(root, { name: "trader-j", person: "Johnny", instructions: "Watch the stack." });
    // A parseable string that is not the writers' ISO
    // form is a value matter, not a shape misshape: the
    // grade passes it and the record keeps its standing
    // read (the updated_at grade's shape-plus-parseability
    // rule).
    rewriteCreatedAt(root, "2026-11-09");
    assert.equal(minis(root).length, 2);
    assert.equal(findMini(root, "alex").created_at, "2026-11-09");
    rewriteCreatedAt(root, mini.created_at);
    assert.equal(findMini(root, mini.id).created_at, mini.created_at);
    assert.equal(findMini(root, "alex").id, mini.id);
    assert.equal(updateMini(root, mini.id, { person: "Alexander" })?.person, "Alexander");
    assert.equal(removeMini(root, "alex"), true);
    assert.deepEqual(minis(root).map(m => m.name), ["trader-j"]);
    assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
