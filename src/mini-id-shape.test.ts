import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertMiniId, findMini, minis, removeMini, spawnMini, updateMini, type Mini } from "./minis.js";
import { openDatabase } from "./sqlite.js";

// Mini id grading (gap found 2026-12-07, hourly run
// 14:04 EST, proven in that run's research): rowToMini
// cast each stored row's JSON straight to Mini, so id
// rode the fold ungraded while id IS the mini record's
// own identity token - findMini resolves a mini by
// exact id before falling back to name,
// miniRemoveBlocker lists every mini as name (id), and
// removeMini's DELETE keys on the record's own id
// field, NOT the row's storage key. Beside one clean
// control, minis stored with id 42, "", "not-a-uuid",
// " sam", null, true, {}, [], and an absent id read
// back raw through minis(), findMini by the mini's
// real UUID died "Mini not found" while listing the
// phantom, removeMini returned false with the row
// still present, and for true / {} / [] removeMini
// died on raw SQLite bind errors. The readers now
// grade every record they return beside the name and
// person grades (the union of the writers' shapes:
// spawnMini mints a UUID, the legacy migration imports
// any non-empty string id, so the grade is a non-empty
// string that is its own trim; shape only, never the
// value), after both doors' store-touch try closes, so
// a shape failure ledgers no mini-store-failed line of
// its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-mini-id-shape-"));
}

function miniRow(over: Record<string, unknown> = {}): Mini {
  return {
    id: "11111111-2222-4333-8444-555555555555", name: "alex",
    person: "Alex", created_at: "2026-12-07T00:00:00.000Z", ...over,
  } as Mini;
}

/** Rewrite the stored id of the scratch root's one
 *  mini through raw SQL, the shape a pre-grade record
 *  or a hand edit leaves. An undefined id deletes the
 *  key, the absent-field shape. The row's storage key
 *  is never touched - the divergence is the point. */
function rewriteId(root: string, id: unknown): void {
  const db = openDatabase(join(root, ".sam", "minis.db"));
  try {
    const row = db.prepare("SELECT id, data FROM minis").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (id === undefined) delete rec.id; else rec.id = id;
    db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("mini-id-shape: the grade dies named on every misshapen id", () => {
  for (const bad of [42, 0, "", "   ", " sam", "trail ", null, undefined, true, ["11111111-2222-4333-8444-555555555555"], { id: 1 }]) {
    assert.throws(
      () => assertMiniId(miniRow({ id: bad })),
      /Mini id is not a valid mini id/,
    );
  }
  for (const good of ["11111111-2222-4333-8444-555555555555", "4202e7ca-6f1d-4a1e-b4da-bc12c3765b39", "mini-1", "legacy-id-7"]) {
    assert.doesNotThrow(() => assertMiniId(miniRow({ id: good })));
  }
});

test("mini-id-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertMiniId(miniRow({ id: " secret-id-value " })),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-id-value"),
  );
});

test("mini-id-shape: misshapen rows die named at both read doors and ledger no mini-store-failed line of their own", () => {
  const root = scratch();
  try {
    const mini = spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    for (const bad of [42, "", " sam", null, undefined]) {
      rewriteId(root, bad);
      assert.throws(() => minis(root), /Mini id is not a valid mini id/);
      assert.throws(() => updateMini(root, mini.id, { person: "Zed" }), /Mini id is not a valid mini id/);
      assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-id-shape: acts that ride the registry read die named instead of acting on a misshapen record blind", () => {
  const root = scratch();
  try {
    spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    rewriteId(root, 42);
    assert.throws(() => findMini(root, "alex"), /Mini id is not a valid mini id/);
    assert.throws(() => removeMini(root, "alex"), /Mini id is not a valid mini id/);
    assert.throws(() => spawnMini(root, { name: "kay", person: "Kay", instructions: "Help Kay." }), /Mini id is not a valid mini id/);
    assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-id-shape: the name and person grades still fire first on a record misshapen in several fields", () => {
  const root = scratch();
  try {
    spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    const db = openDatabase(join(root, ".sam", "minis.db"));
    try {
      const row = db.prepare("SELECT id, data FROM minis").get() as { id: string; data: string };
      const rec = JSON.parse(row.data) as Record<string, unknown>;
      rec.name = "SAM"; rec.person = 42; rec.id = 42;
      db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
      assert.throws(() => minis(root), /Mini name is not a valid mini name/);
      rec.name = "alex";
      db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
      assert.throws(() => minis(root), /Mini person is not a valid mini person/);
      rec.person = "Alex";
      db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
      assert.throws(() => minis(root), /Mini id is not a valid mini id/);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-id-shape: a well-shaped id for a different mini still reads, and clean minis read, resolve, update, and remove back exactly", () => {
  const root = scratch();
  try {
    assert.deepEqual(minis(root), []);
    const mini = spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    spawnMini(root, { name: "trader-j", person: "Johnny", instructions: "Watch the stack." });
    // A well-shaped id that names no row key is a value
    // matter, not a shape misshape: the grade passes it
    // and the record keeps its standing read. A legacy
    // migration-shaped id ("mini-1" in the store suite)
    // is a writer shape too and reads the same way.
    rewriteId(root, "99999999-8888-4777-8666-555555555555");
    assert.equal(minis(root).length, 2);
    assert.equal(findMini(root, "99999999-8888-4777-8666-555555555555").name, "alex");
    rewriteId(root, "mini-legacy-1");
    assert.equal(findMini(root, "mini-legacy-1").name, "alex");
    rewriteId(root, mini.id);
    assert.equal(findMini(root, mini.id).name, "alex");
    assert.equal(findMini(root, "alex").id, mini.id);
    assert.equal(updateMini(root, mini.id, { person: "Alexander" })?.person, "Alexander");
    assert.equal(removeMini(root, "alex"), true);
    assert.deepEqual(minis(root).map(m => m.name), ["trader-j"]);
    assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
