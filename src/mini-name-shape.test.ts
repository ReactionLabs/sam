import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertMiniName, findMini, minis, removeMini, spawnMini, updateMini, type Mini } from "./minis.js";
import { openDatabase } from "./sqlite.js";

// Mini name grading (gap found 2026-12-06, hourly run
// 18:04 EST, proven in that run's research): rowToMini
// cast each stored row's JSON straight to Mini, so name
// rode the fold ungraded while name IS the mini's profile
// - the scoped SAM's identity every read path keys on
// (the dashboard finds the record by exact name, the mini
// door builds its served names from minis(), spawn
// validation's duplicate check compares exact names).
// Beside one clean control, minis stored with name "SAM"
// and 42 read back raw through minis() and through
// updateMini's findMiniRow read. The readers now grade
// every record they return (shape only, never the value),
// after both doors' store-touch try closes, so a shape
// failure ledgers no mini-store-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-mini-name-shape-"));
}

function miniRow(over: Record<string, unknown> = {}): Mini {
  return {
    id: "11111111-2222-4333-8444-555555555555", name: "alex",
    person: "Alex", created_at: "2026-12-06T00:00:00.000Z", ...over,
  } as Mini;
}

/** Rewrite the stored name of the scratch root's one
 *  mini through raw SQL, the shape a pre-grade record or
 *  a hand edit leaves. */
function rewriteName(root: string, name: unknown): void {
  const db = openDatabase(join(root, ".sam", "minis.db"));
  try {
    const row = db.prepare("SELECT id, data FROM minis").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.name = name;
    db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("mini-name-shape: the grade dies named on every misshapen name", () => {
  for (const bad of ["SAM", "Alex", "has space", "", "-bad", "_bad", "a".repeat(65), 42, 0, null, undefined, true, ["alex"], { n: 1 }]) {
    assert.throws(
      () => assertMiniName(miniRow({ name: bad })),
      /Mini name is not a valid mini name/,
    );
  }
  for (const good of ["sam", "alex", "trader-j", "a", "a.b-c_d9"]) {
    assert.doesNotThrow(() => assertMiniName(miniRow({ name: good })));
  }
});

test("mini-name-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertMiniName(miniRow({ name: "SecretMiniName" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretMiniName"),
  );
});

test("mini-name-shape: misshapen rows die named at both read doors and ledger no mini-store-failed line of their own", () => {
  const root = scratch();
  try {
    const mini = spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    for (const bad of ["SAM", 42]) {
      rewriteName(root, bad);
      assert.throws(() => minis(root), /Mini name is not a valid mini name/);
      assert.throws(() => updateMini(root, mini.id, { person: "Zed" }), /Mini name is not a valid mini name/);
      assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-name-shape: acts that ride the registry read die named instead of acting on a misshapen record blind", () => {
  const root = scratch();
  try {
    spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    rewriteName(root, "SAM");
    assert.throws(() => findMini(root, "alex"), /Mini name is not a valid mini name/);
    assert.throws(() => removeMini(root, "alex"), /Mini name is not a valid mini name/);
    assert.throws(() => spawnMini(root, { name: "kay", person: "Kay", instructions: "Help Kay." }), /Mini name is not a valid mini name/);
    assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-name-shape: clean minis read and update back exactly, and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(minis(root), []);
    const mini = spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    spawnMini(root, { name: "trader-j", person: "Johnny", instructions: "Watch the stack." });
    assert.deepEqual(minis(root).map(m => m.name), ["alex", "trader-j"]);
    assert.equal(findMini(root, "alex").id, mini.id);
    assert.equal(updateMini(root, mini.id, { person: "Alexander" })?.person, "Alexander");
    assert.equal(minis(root)[0].person, "Alexander");
    assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
