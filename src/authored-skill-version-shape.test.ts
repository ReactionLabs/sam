import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertAuthoredSkillVersion, authoredSkills, runSkillCurator,
  updateAuthoredSkill, type AuthoredSkill,
} from "./skill-author.js";

// Authored skill version grading (gap found 2026-12-10,
// hourly run 01:04 EST, proven in that run's research):
// rowToAuthored graded only the stored name, source, and
// actor, so a stored version rode the fold ungraded while
// version IS the authored record's revision counter
// (authoredSkills feeds the dashboard status and the CLI
// skills authored view, the curator's orphan check prints
// it, and findAuthoredRow serves the record to
// writeAuthoredSkill's prior lookup, whose patch path
// computes prior.version + 1 - a stored "2" would
// concatenate to "21"). Beside one clean record, records
// stored with version 0, -1, 1.5, "2", "v2", null, true,
// {}, [], or 2^53 all read back raw through
// authoredSkills() unnamed, and a record stored with
// version absent read back with the field silently
// missing. The fold now grades every record through
// assertAuthoredSkillVersion beside assertAuthoredSkillName,
// assertAuthoredSkillSource, and assertAuthoredSkillActor,
// and the grade runs after the store touch closes - a
// shape failure is not a store failure, so no
// skill-authors-store-failed line is ledgered for it. The
// stored value never enters the error. This is the skill
// authors registry grading series' fourth field, after
// name, source, and actor.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-authored-skill-version-shape-"));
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

/** Rewrite one stored version the way a pre-grade record
 *  or a hand edit of skill-authors.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonVersion(root: string, rowName: string, version: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.version; else rec.version = version;
    db.prepare("UPDATE skill_authors SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedVersion(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { version?: unknown }).version;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-authors-store-failed" }).length;
}

test("authored-skill-version-shape: the grade dies named on every version outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, "2", "v2", null, undefined, true, {}, [], 2 ** 53]) {
    assert.throws(
      () => assertAuthoredSkillVersion(record({ version: bad as number })),
      /Authored skill version is not a valid version/,
    );
  }
  assert.doesNotThrow(() => assertAuthoredSkillVersion(record()));
  assert.doesNotThrow(() => assertAuthoredSkillVersion(record({ version: 2 })));
  assert.doesNotThrow(() => assertAuthoredSkillVersion(record({ version: 9007199254740991 })));
  assert.throws(
    () => assertAuthoredSkillVersion(record({ version: 987654.5 })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("authored-skill-version-shape: a poisoned version fails the registry read named, with no skill-authors-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill" })]);
    poisonVersion(root, "beta-skill", 0);
    assert.throws(() => authoredSkills(root), /Authored skill version is not a valid version/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedVersion(root, "alpha-skill"), 1);
    assert.equal(storedVersion(root, "beta-skill"), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-version-shape: a poisoned version stops the curator door named instead of folding a false revision into its orphan check", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonVersion(root, "alpha-skill", "2");
    assert.throws(() => runSkillCurator(root), /Authored skill version is not a valid version/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-version-shape: a poisoned version stops the single-row write door named and patches nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonVersion(root, "alpha-skill", 1.5);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill version is not a valid version/);
    assert.equal(storedVersion(root, "alpha-skill"), 1.5);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-version-shape: an absent version fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonVersion(root, "alpha-skill", undefined, true);
    assert.throws(() => authoredSkills(root), /Authored skill version is not a valid version/);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill version is not a valid version/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-version-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", actor: "operator", version: 3 });
    const gamma = record({ name: "gamma-skill", actor: "ghost-profile", version: 2 });
    seed(root, [alpha, beta, gamma]);
    assert.deepEqual(authoredSkills(root), [alpha, beta, gamma]);
    const patched = updateAuthoredSkill(root, "alpha-skill", { version: 7 });
    assert.equal(patched?.version, 7);
    assert.deepEqual(authoredSkills(root).map(s => s.version), [7, 3, 2]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
