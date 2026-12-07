import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertMiniPerson, findMini, minis, removeMini, spawnMini, updateMini, type Mini } from "./minis.js";
import { openDatabase } from "./sqlite.js";

// Mini person grading (gap found 2026-12-07, hourly run
// 04:04 EST, proven in that run's research): rowToMini
// cast each stored row's JSON straight to Mini, so person
// rode the fold ungraded while person IS the mini's human
// - the person the scoped SAM serves, printed raw by the
// dashboard status payload and the manage rail and served
// by the mini door page as the person's own name. Beside
// one clean control, minis stored with person 42, "",
// whitespace only, a 200-char string, null, an absent
// person, and an untrimmed padded string read back raw
// through minis() and through updateMini's findMiniRow
// read. The readers now grade every record they return
// beside the name grade (the writers' stored shape only:
// a string that is its own trim, non-empty, at most 80
// chars; shape only, never the value), after both doors'
// store-touch try closes, so a shape failure ledgers no
// mini-store-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-mini-person-shape-"));
}

function miniRow(over: Record<string, unknown> = {}): Mini {
  return {
    id: "11111111-2222-4333-8444-555555555555", name: "alex",
    person: "Alex", created_at: "2026-12-07T00:00:00.000Z", ...over,
  } as Mini;
}

/** Rewrite the stored person of the scratch root's one
 *  mini through raw SQL, the shape a pre-grade record or
 *  a hand edit leaves. An undefined person deletes the
 *  key, the absent-field shape. */
function rewritePerson(root: string, person: unknown): void {
  const db = openDatabase(join(root, ".sam", "minis.db"));
  try {
    const row = db.prepare("SELECT id, data FROM minis").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (person === undefined) delete rec.person; else rec.person = person;
    db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("mini-person-shape: the grade dies named on every misshapen person", () => {
  for (const bad of [42, 0, "", "   ", "x".repeat(81), "x".repeat(200), "  padded  ", " lead", "trail ", null, undefined, true, ["Alex"], { p: 1 }]) {
    assert.throws(
      () => assertMiniPerson(miniRow({ person: bad })),
      /Mini person is not a valid mini person/,
    );
  }
  for (const good of ["Alex", "A", "Mary Jane Watson-Parker", "x".repeat(80)]) {
    assert.doesNotThrow(() => assertMiniPerson(miniRow({ person: good })));
  }
});

test("mini-person-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertMiniPerson(miniRow({ person: "  SecretPersonName  " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretPersonName"),
  );
});

test("mini-person-shape: misshapen rows die named at both read doors and ledger no mini-store-failed line of their own", () => {
  const root = scratch();
  try {
    const mini = spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    for (const bad of [42, "", "x".repeat(200), null, undefined]) {
      rewritePerson(root, bad);
      assert.throws(() => minis(root), /Mini person is not a valid mini person/);
      assert.throws(() => updateMini(root, mini.id, { person: "Zed" }), /Mini person is not a valid mini person/);
      assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-person-shape: acts that ride the registry read die named instead of acting on a misshapen record blind", () => {
  const root = scratch();
  try {
    spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    rewritePerson(root, 42);
    assert.throws(() => findMini(root, "alex"), /Mini person is not a valid mini person/);
    assert.throws(() => removeMini(root, "alex"), /Mini person is not a valid mini person/);
    assert.throws(() => spawnMini(root, { name: "kay", person: "Kay", instructions: "Help Kay." }), /Mini person is not a valid mini person/);
    assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-person-shape: the name grade still fires first on a record misshapen in both fields", () => {
  const root = scratch();
  try {
    spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    const db = openDatabase(join(root, ".sam", "minis.db"));
    try {
      const row = db.prepare("SELECT id, data FROM minis").get() as { id: string; data: string };
      const rec = JSON.parse(row.data) as Record<string, unknown>;
      rec.name = "SAM"; rec.person = 42;
      db.prepare("UPDATE minis SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
    } finally { db.close(); }
    assert.throws(() => minis(root), /Mini name is not a valid mini name/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mini-person-shape: clean minis read and update back exactly, and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(minis(root), []);
    const mini = spawnMini(root, { name: "alex", person: "Alex", instructions: "Help Alex." });
    spawnMini(root, { name: "trader-j", person: "Johnny", instructions: "Watch the stack." });
    assert.deepEqual(minis(root).map(m => m.person), ["Alex", "Johnny"]);
    assert.equal(findMini(root, "alex").person, "Alex");
    assert.equal(updateMini(root, mini.id, { person: "Alexander" })?.person, "Alexander");
    assert.equal(minis(root)[0].person, "Alexander");
    assert.equal(readActivity(root, 100, { kind: "mini-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
