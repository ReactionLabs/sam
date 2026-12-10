import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertAuthoredSkillUpdatedAt, authoredSkills, runSkillCurator,
  updateAuthoredSkill, type AuthoredSkill,
} from "./skill-author.js";

// Authored skill updatedAt grading (gap found 2026-12-10,
// hourly run 03:04 EST, proven in that run's research):
// rowToAuthored graded only the stored name, source,
// actor, version, and createdAt, so a stored updatedAt
// rode the fold ungraded while updatedAt IS the authored
// record's last-change stamp (authoredSkills feeds the
// dashboard status and the CLI skills authored view, and
// findAuthoredRow serves the record to
// updateAuthoredSkill and writeAuthoredSkill's prior
// lookup, whose patch path spreads the prior record and
// overwrites updatedAt with the new stamp). Beside one
// clean record, records stored with updatedAt 42, "",
// "not-a-date", null, true, {}, [], 123.5, or
// "2026-13-45T99:99:99Z" all read back raw through
// authoredSkills() unnamed, a record stored with
// updatedAt absent read back with the field silently
// missing, and updateAuthoredSkill against the
// absent-stamp record succeeded with no grade. The fold
// now grades every record through
// assertAuthoredSkillUpdatedAt beside
// assertAuthoredSkillName, assertAuthoredSkillSource,
// assertAuthoredSkillActor, assertAuthoredSkillVersion,
// and assertAuthoredSkillCreatedAt, and the grade runs
// after the store touch closes - a shape failure is not
// a store failure, so no skill-authors-store-failed line
// is ledgered for it. The stored value never enters the
// error. This is the skill authors registry grading
// series' sixth and final field, after name, source,
// actor, version, and createdAt; the series closes here.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-authored-skill-updatedat-shape-"));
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

/** Rewrite one stored updatedAt the way a pre-grade record
 *  or a hand edit of skill-authors.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonUpdatedAt(root: string, rowName: string, updatedAt: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.updatedAt; else rec.updatedAt = updatedAt;
    db.prepare("UPDATE skill_authors SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedUpdatedAt(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-authors.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_authors WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { updatedAt?: unknown }).updatedAt;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-authors-store-failed" }).length;
}

test("authored-skill-updatedat-shape: the grade dies named on every updatedAt outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [42, "", "not-a-date", null, undefined, true, {}, [], 123.5, "2026-13-45T99:99:99Z"]) {
    assert.throws(
      () => assertAuthoredSkillUpdatedAt(record({ updatedAt: bad as string })),
      /Authored skill updatedAt is not a valid timestamp/,
    );
  }
  assert.doesNotThrow(() => assertAuthoredSkillUpdatedAt(record()));
  assert.doesNotThrow(() => assertAuthoredSkillUpdatedAt(record({ updatedAt: "2026-12-01T00:00:00.000Z" })));
  assert.throws(
    () => assertAuthoredSkillUpdatedAt(record({ updatedAt: "not-a-date-987654" })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("authored-skill-updatedat-shape: a poisoned updatedAt fails the registry read named, with no skill-authors-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill" })]);
    poisonUpdatedAt(root, "beta-skill", "not-a-date");
    assert.throws(() => authoredSkills(root), /Authored skill updatedAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedUpdatedAt(root, "alpha-skill"), "2026-11-10T13:13:29.115Z");
    assert.equal(storedUpdatedAt(root, "beta-skill"), "not-a-date");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-updatedat-shape: a poisoned updatedAt stops the curator door named instead of folding a false last-change time into its findings", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonUpdatedAt(root, "alpha-skill", 42);
    assert.throws(() => runSkillCurator(root), /Authored skill updatedAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-updatedat-shape: a poisoned updatedAt stops the single-row write door named and patches nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonUpdatedAt(root, "alpha-skill", "");
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill updatedAt is not a valid timestamp/);
    assert.equal(storedUpdatedAt(root, "alpha-skill"), "");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-updatedat-shape: an absent updatedAt fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonUpdatedAt(root, "alpha-skill", undefined, true);
    assert.throws(() => authoredSkills(root), /Authored skill updatedAt is not a valid timestamp/);
    assert.throws(() => updateAuthoredSkill(root, "alpha-skill", { version: 9 }), /Authored skill updatedAt is not a valid timestamp/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("authored-skill-updatedat-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", actor: "operator", version: 3, createdAt: "2026-11-11T09:00:00.000Z", updatedAt: "2026-11-12T09:00:00.000Z" });
    const gamma = record({ name: "gamma-skill", actor: "ghost-profile", version: 2 });
    seed(root, [alpha, beta, gamma]);
    assert.deepEqual(authoredSkills(root), [alpha, beta, gamma]);
    const patched = updateAuthoredSkill(root, "alpha-skill", { version: 7 });
    assert.equal(patched?.version, 7);
    assert.equal(patched?.updatedAt, "2026-11-10T13:13:29.115Z");
    assert.deepEqual(authoredSkills(root).map(s => s.version), [7, 3, 2]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
