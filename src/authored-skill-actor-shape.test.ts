import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertAuthoredSkillActor, authoredSkills, runSkillCurator,
  updateAuthoredSkill, type AuthoredSkill,
} from "./skill-author.js";

// Authored skill actor grading (gap found 2026-12-10,
// hourly run 00:04 EST, proven in that run's research):
// rowToAuthored graded only the stored name and source,
// so a stored actor rode the fold ungraded while actor
// IS the authored record's attribution (who authored
// the skill; authoredSkills feeds the dashboard status
// and the CLI skills authored view, and findAuthoredRow
// serves the record to updateAuthoredSkill and
// writeAuthoredSkill's prior lookup, whose patch path
// spreads the prior record, actor included). Beside one
// clean record, records stored with actor "", "Dip",
// "DIP", " sam", "sam ", "a b", "-bad", "9bad",
// "../escape", "a/b", "_bad", a 65-char string, 42,
// null, true, {}, [], or 123.5 all read back raw through
// authoredSkills() unnamed, and a record stored with
// actor absent read back with the field silently
// missing. The fold now grades every record through
// assertAuthoredSkillActor beside assertAuthoredSkillName
// and assertAuthoredSkillSource, and the grade runs
// after the store touch closes - a shape failure is not
// a store failure, so no skill-authors-store-failed
// line is ledgered for it. The grade is shape only,
// never a registry-existence ruling: a well-formed actor
// naming a since-removed profile still reads back
// exactly. The stored value never enters the error.
// This is the skill authors registry grading series'
// third field, after name and source.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-authored-skill-actor-shape-"));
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

/** Rewrite one stored actor the way a pre-grade record
 *  or a hand edit of skill-authors.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonActor(root: string, rowName: string, actor: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.actor; else rec.actor = actor;
    db.prepare("UPDATE skill_authors SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedActor(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { actor?: unknown }).actor;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-authors-store-failed" }).length;
}

test("authored-skill-actor-shape: the grade dies named on every actor outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", "Dip", "DIP", " sam", "sam ", "a b", "-bad", "9bad", "../escape", "a/b", "_bad", "a".repeat(65), 42, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertAuthoredSkillActor(record({ actor: bad as string })),
      /Authored skill actor is not a valid actor/,
    );
  }
  assert.doesNotThrow(() => assertAuthoredSkillActor(record()));
  assert.doesNotThrow(() => assertAuthoredSkillActor(record({ actor: "sam" })));
  assert.doesNotThrow(() => assertAuthoredSkillActor(record({ actor: "operator" })));
  assert.doesNotThrow(() => assertAuthoredSkillActor(record({ actor: "ghost-profile" })));
  assert.throws(
    () => assertAuthoredSkillActor(record({ actor: "Secret Actor 987654" })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("authored-skill-actor-shape: a poisoned actor fails the registry read named, with no skill-authors-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill" })]);
    poisonActor(root, "beta-skill", "Dip");
    assert.throws(() => authoredSkills(root), /Authored skill actor is not a valid actor/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedActor(root, "alpha-skill"), "dip");
    assert.equal(storedActor(root, "beta-skill"), "Dip");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-actor-shape: a poisoned actor stops the curator door named instead of folding false attribution into its orphan check", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonActor(root, "alpha-skill", 42);
    assert.throws(() => runSkillCurator(root), /Authored skill actor is not a valid actor/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-actor-shape: a poisoned actor stops the single-row write door named and patches nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonActor(root, "alpha-skill", null);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill actor is not a valid actor/);
    assert.equal(storedActor(root, "alpha-skill"), null);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-actor-shape: an absent actor fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonActor(root, "alpha-skill", undefined, true);
    assert.throws(() => authoredSkills(root), /Authored skill actor is not a valid actor/);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill actor is not a valid actor/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-actor-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", actor: "operator", version: 3 });
    const ghost = record({ name: "gamma-skill", actor: "ghost-profile", version: 2 });
    seed(root, [alpha, beta, ghost]);
    assert.deepEqual(authoredSkills(root), [alpha, beta, ghost]);
    const patched = updateAuthoredSkill(root, "alpha-skill", { version: 7 });
    assert.equal(patched?.actor, "dip");
    assert.equal(patched?.version, 7);
    assert.deepEqual(authoredSkills(root).map(s => s.actor), ["dip", "operator", "ghost-profile"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
