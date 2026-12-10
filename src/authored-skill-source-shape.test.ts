import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertAuthoredSkillSource, authoredSkills, runSkillCurator,
  updateAuthoredSkill, type AuthoredSkill,
} from "./skill-author.js";

// Authored skill source grading (gap found 2026-12-09,
// hourly run 23:04 EST, proven in that run's research):
// rowToAuthored graded only the stored name, so a stored
// source rode the fold ungraded while source IS the
// authored record's provenance claim (the AuthoredSkill
// type declares it the literal "sam-authored", and
// authoredSkills feeds the dashboard status and the CLI
// skills authored view - the registry exists precisely
// to prove SAM authored the skill). Beside one clean
// record, records stored with source "", "github",
// "sam authored", "SAM-AUTHORED", " sam-authored",
// "sam-authored ", "registry", 42, null, true, {}, [],
// or 123.5 all read back raw through authoredSkills()
// unnamed, and a record stored with source absent read
// back with the field silently missing. The fold now
// grades every record through assertAuthoredSkillSource
// beside assertAuthoredSkillName, and the grade runs
// after the store touch closes - a shape failure is not
// a store failure, so no skill-authors-store-failed
// line is ledgered for it. The stored value never
// enters the error. This is the skill authors registry
// grading series' second field, after name.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-authored-skill-source-shape-"));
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

/** Rewrite one stored source the way a pre-grade record
 *  or a hand edit of skill-authors.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonSource(root: string, rowName: string, source: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.source; else rec.source = source;
    db.prepare("UPDATE skill_authors SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedSource(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { source?: unknown }).source;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-authors-store-failed" }).length;
}

test("authored-skill-source-shape: the grade dies named on every source outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", "github", "sam authored", "SAM-AUTHORED", " sam-authored", "sam-authored ", "registry", 42, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertAuthoredSkillSource(record({ source: bad as AuthoredSkill["source"] })),
      /Authored skill source is not a valid skill source/,
    );
  }
  assert.doesNotThrow(() => assertAuthoredSkillSource(record()));
  assert.throws(
    () => assertAuthoredSkillSource(record({ source: "secret-source-987654" as AuthoredSkill["source"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("authored-skill-source-shape: a poisoned source fails the registry read named, with no skill-authors-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill" })]);
    poisonSource(root, "beta-skill", "github");
    assert.throws(() => authoredSkills(root), /Authored skill source is not a valid skill source/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedSource(root, "alpha-skill"), "sam-authored");
    assert.equal(storedSource(root, "beta-skill"), "github");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-source-shape: a poisoned source stops the curator door named instead of folding false provenance into its orphan check", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonSource(root, "alpha-skill", 42);
    assert.throws(() => runSkillCurator(root), /Authored skill source is not a valid skill source/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-source-shape: a poisoned source stops the single-row write door named and patches nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonSource(root, "alpha-skill", null);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill source is not a valid skill source/);
    assert.equal(storedSource(root, "alpha-skill"), null);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-source-shape: an absent source fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonSource(root, "alpha-skill", undefined, true);
    assert.throws(() => authoredSkills(root), /Authored skill source is not a valid skill source/);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill source is not a valid skill source/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-source-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", actor: "operator", version: 3 });
    seed(root, [alpha, beta]);
    assert.deepEqual(authoredSkills(root), [alpha, beta]);
    const patched = updateAuthoredSkill(root, "alpha-skill", { version: 7 });
    assert.equal(patched?.source, "sam-authored");
    assert.equal(patched?.version, 7);
    assert.deepEqual(authoredSkills(root).map(s => s.source), ["sam-authored", "sam-authored"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
