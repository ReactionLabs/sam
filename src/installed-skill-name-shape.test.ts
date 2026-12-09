import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertInstalledSkillName, findInstalledSkill, installedSkills,
  removeInstalledSkill, skillRemoveBlocker, updateInstalledSkill,
  type InstalledSkill,
} from "./skill-registry.js";

// Installed skill name grading (gap found 2026-12-09,
// hourly run 16:04 EST, proven in that run's research):
// rowToInstalled cast each stored row's JSON straight to
// InstalledSkill with no grades at all, so a stored name
// rode the fold ungraded while name IS the install's key
// and identity (the row's primary key, the registry's
// naming surface, and the path removeInstalledSkill
// recursively deletes). Beside one clean install, records
// stored with name "", " Alpha-Skill", "ALPHA-SKILL",
// "a b", "../escape", "a/b", "-bad", "_bad", 42, null,
// true, {}, [], or a 101-char string all read back raw
// through installedSkills() unnamed, and a record stored
// with name absent read back with the field silently
// missing. The fold now grades every record, and the
// grade runs after the store touch closes - a shape
// failure is not a store failure, so no
// skill-installs-store-failed line is ledgered for it.
// The stored value never enters the error.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-installed-skill-name-shape-"));
}

function record(over: Partial<InstalledSkill> = {}): InstalledSkill {
  return {
    name: "alpha-skill", source: "acme/widgets", ref: "acme/widgets@alpha-skill",
    files: 2, installedAt: "2026-11-10T13:13:29.115Z", actor: "dip", ...over,
  };
}

function seed(root: string, records: InstalledSkill[]): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "skill-installs.json"), JSON.stringify(records));
  installedSkills(root);
}

/** Rewrite one stored name the way a pre-grade record
 *  or a hand edit of skill-installs.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonName(root: string, rowName: string, name: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.name; else rec.name = name;
    db.prepare("UPDATE skill_installs SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedName(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { name?: unknown }).name;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-installs-store-failed" }).length;
}

test("installed-skill-name-shape: the grade dies named on every name outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", " Alpha-Skill", "alpha-skill ", "ALPHA-SKILL", "a b", "../escape", "a/b", "-bad", "_bad", "a".repeat(101), 42, 0, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertInstalledSkillName(record({ name: bad as InstalledSkill["name"] })),
      /Installed skill name is not a valid skill name/,
    );
  }
  for (const good of ["alpha-skill", "webclaw", "git-commit", "a", "0abc", "a_b-c9", "a".repeat(100)]) {
    assert.doesNotThrow(() => assertInstalledSkillName(record({ name: good })));
  }
  assert.throws(
    () => assertInstalledSkillName(record({ name: "../secret-name-value" as InstalledSkill["name"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-name-value"),
  );
});

test("installed-skill-name-shape: a poisoned name fails the registry read named, with no skill-installs-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill", ref: "acme/widgets@beta-skill" })]);
    poisonName(root, "beta-skill", "../escape");
    assert.throws(() => installedSkills(root), /Installed skill name is not a valid skill name/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedName(root, "alpha-skill"), "alpha-skill");
    assert.equal(storedName(root, "beta-skill"), "../escape");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-name-shape: a poisoned name stops the registry naming doors named instead of naming a phantom registry", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonName(root, "alpha-skill", "ALPHA-SKILL");
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill name is not a valid skill name/);
    assert.throws(() => skillRemoveBlocker(root, "alpha-skill"), /Installed skill name is not a valid skill name/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-name-shape: a poisoned name stops the single-row write doors named and patches or removes nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonName(root, "alpha-skill", "../escape");
    assert.throws(() => updateInstalledSkill(root, "alpha-skill", { files: 9 }), /Installed skill name is not a valid skill name/);
    assert.throws(() => removeInstalledSkill(root, "alpha-skill"), /Installed skill name is not a valid skill name/);
    assert.equal(storedName(root, "alpha-skill"), "../escape");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-name-shape: an absent name fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonName(root, "alpha-skill", undefined, true);
    assert.throws(() => installedSkills(root), /Installed skill name is not a valid skill name/);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill name is not a valid skill name/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-name-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", ref: "acme/widgets@beta-skill" });
    seed(root, [alpha, beta]);
    assert.deepEqual(installedSkills(root), [alpha, beta]);
    assert.deepEqual(findInstalledSkill(root, "beta-skill"), beta);
    const patched = updateInstalledSkill(root, "alpha-skill", { files: 7 });
    assert.equal(patched?.files, 7);
    assert.equal(patched?.name, "alpha-skill");
    assert.equal(installedSkills(root)[0]?.files, 7);
    assert.equal(removeInstalledSkill(root, "beta-skill"), true);
    assert.deepEqual(installedSkills(root).map(s => s.name), ["alpha-skill"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
