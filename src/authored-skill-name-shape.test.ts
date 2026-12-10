import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertAuthoredSkillName, authoredSkills, runSkillCurator,
  updateAuthoredSkill, type AuthoredSkill,
} from "./skill-author.js";

// Authored skill name grading (gap found 2026-12-09,
// hourly run 22:04 EST, proven in that run's research):
// rowToAuthored cast each stored row's JSON straight to
// AuthoredSkill with no grading at all, so a stored name
// rode the fold ungraded while name IS the authored
// record's key and identity (authoredSkills feeds the
// dashboard status and the CLI skills authored view,
// skillDraftIsPatch decides SAM's patch ownership by it,
// the curator's orphan check keys on it). Beside one
// clean record, records stored with name "", "Alpha",
// " alpha", "alpha ", "a b", "-bad", "_bad", "../escape",
// "a/b", a 101-char string, 42, null, true, {}, [], or
// 123.5 all read back raw through authoredSkills()
// unnamed, and a record stored with name absent read
// back with the field silently missing. The fold now
// grades every record through assertAuthoredSkillName,
// and the grade runs after the store touch closes - a
// shape failure is not a store failure, so no
// skill-authors-store-failed line is ledgered for it.
// The stored value never enters the error. This opens
// the skill authors registry grading series at its
// first field.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-authored-skill-name-shape-"));
}

function record(over: Partial<AuthoredSkill> = {}): AuthoredSkill {
  return {
    name: "alpha-skill", source: "sam-authored", actor: "dip", version: 1,
    createdAt: "2026-11-10T13:13:29.115Z", updatedAt: "2026-11-10T13:13:29.115Z", ...over,
  };
}

function seed(root: string, records: AuthoredSkill[]): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "skill-authors.json"), JSON.stringify(records));
  authoredSkills(root);
}

/** Rewrite one stored name the way a pre-grade record
 *  or a hand edit of skill-authors.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonName(root: string, rowName: string, name: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.name; else rec.name = name;
    db.prepare("UPDATE skill_authors SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedName(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { name?: unknown }).name;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-authors-store-failed" }).length;
}

test("authored-skill-name-shape: the grade dies named on every name outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", "Alpha", " alpha", "alpha ", "a b", "-bad", "_bad", "../escape", "a/b", "a".repeat(101), 42, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertAuthoredSkillName(record({ name: bad as AuthoredSkill["name"] })),
      /Authored skill name is not a valid skill name/,
    );
  }
  for (const good of ["alpha-skill", "a", "0first", "skill_2", "a".repeat(100)]) {
    assert.doesNotThrow(() => assertAuthoredSkillName(record({ name: good })));
  }
  assert.throws(
    () => assertAuthoredSkillName(record({ name: "../secret-name-987654" as AuthoredSkill["name"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("authored-skill-name-shape: a poisoned name fails the registry read named, with no skill-authors-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill" })]);
    poisonName(root, "beta-skill", "Alpha");
    assert.throws(() => authoredSkills(root), /Authored skill name is not a valid skill name/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedName(root, "alpha-skill"), "alpha-skill");
    assert.equal(storedName(root, "beta-skill"), "Alpha");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-name-shape: a poisoned name stops the curator door named instead of folding a phantom into its orphan check", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonName(root, "alpha-skill", 42);
    assert.throws(() => runSkillCurator(root), /Authored skill name is not a valid skill name/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-name-shape: a poisoned name stops the single-row write door named and patches nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonName(root, "alpha-skill", null);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill name is not a valid skill name/);
    assert.equal(storedName(root, "alpha-skill"), null);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-name-shape: an absent name fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonName(root, "alpha-skill", undefined, true);
    assert.throws(() => authoredSkills(root), /Authored skill name is not a valid skill name/);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill name is not a valid skill name/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-name-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", actor: "operator", version: 3 });
    seed(root, [alpha, beta]);
    assert.deepEqual(authoredSkills(root), [alpha, beta]);
    const patched = updateAuthoredSkill(root, "alpha-skill", { version: 7 });
    assert.equal(patched?.name, "alpha-skill");
    assert.equal(patched?.version, 7);
    assert.deepEqual(authoredSkills(root).map(s => s.name), ["alpha-skill", "beta-skill"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
