import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertInstalledSkillRef, findInstalledSkill, installedSkills,
  removeInstalledSkill, skillRemoveBlocker, updateInstalledSkill,
  type InstalledSkill,
} from "./skill-registry.js";

// Installed skill ref grading (gap found 2026-12-09,
// hourly run 18:04 EST, proven in that run's research):
// rowToInstalled graded only the stored name and source,
// so a stored ref rode the fold ungraded while ref IS
// the install's exact re-install reference (the
// owner/repo[@skill] string installSkill was invoked
// with, served by the registry reads). Beside one clean
// install, records stored with ref "", "acme", "acme/",
// "/widgets", "ac.me/widgets@x", "acme/widgets@",
// "acme/widgets@a b", "acme//widgets",
// "acme/widgets/extra/more", " acme/widgets",
// "acme/widgets ", "acme/widgets@@x", 42, null, true,
// {}, [], or 123.5 all read back raw through
// installedSkills() unnamed, and a record stored with
// ref absent read back with the field silently missing.
// The fold now grades every record beside the name and
// source grades, and the grade runs after the store
// touch closes - a shape failure is not a store failure,
// so no skill-installs-store-failed line is ledgered
// for it. The stored value never enters the error.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-installed-skill-ref-shape-"));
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

/** Rewrite one stored ref the way a pre-grade record
 *  or a hand edit of skill-installs.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonRef(root: string, rowName: string, ref: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.ref; else rec.ref = ref;
    db.prepare("UPDATE skill_installs SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedRef(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { ref?: unknown }).ref;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-installs-store-failed" }).length;
}

test("installed-skill-ref-shape: the grade dies named on every ref outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", "acme", "acme/", "/widgets", "ac.me/widgets@x", "acme/widgets@", "acme/widgets@a b", "acme//widgets", "acme/widgets/extra/more", " acme/widgets", "acme/widgets ", "acme/widgets@@x", "acme/widgets/", "@acme/widgets", 42, 0, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertInstalledSkillRef(record({ ref: bad as InstalledSkill["ref"] })),
      /Installed skill ref is not a valid skill ref/,
    );
  }
  for (const good of ["acme/widgets", "acme/widgets@alpha-skill", "acme/widgets/alpha-skill", "0xmassi/webclaw-skill@webclaw", "a/b", "a/b@c", "owner/repo.name@skill.name", "owner/repo_name", "a-b_c/d.e-f_g@h"]) {
    assert.doesNotThrow(() => assertInstalledSkillRef(record({ ref: good })));
  }
  assert.throws(
    () => assertInstalledSkillRef(record({ ref: "secret-owner/secret-repo/extra/more" as InstalledSkill["ref"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-owner"),
  );
});

test("installed-skill-ref-shape: a poisoned ref fails the registry read named, with no skill-installs-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill", ref: "acme/widgets@beta-skill" })]);
    poisonRef(root, "beta-skill", "ac.me/widgets@beta-skill");
    assert.throws(() => installedSkills(root), /Installed skill ref is not a valid skill ref/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedRef(root, "alpha-skill"), "acme/widgets@alpha-skill");
    assert.equal(storedRef(root, "beta-skill"), "ac.me/widgets@beta-skill");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-ref-shape: a poisoned ref stops the registry naming doors named instead of naming a phantom registry", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonRef(root, "alpha-skill", 42);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill ref is not a valid skill ref/);
    assert.throws(() => skillRemoveBlocker(root, "alpha-skill"), /Installed skill ref is not a valid skill ref/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-ref-shape: a poisoned ref stops the single-row write doors named and patches or removes nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonRef(root, "alpha-skill", "acme/widgets/extra/more");
    assert.throws(() => updateInstalledSkill(root, "alpha-skill", { files: 9 }), /Installed skill ref is not a valid skill ref/);
    assert.throws(() => removeInstalledSkill(root, "alpha-skill"), /Installed skill ref is not a valid skill ref/);
    assert.equal(storedRef(root, "alpha-skill"), "acme/widgets/extra/more");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-ref-shape: an absent ref fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonRef(root, "alpha-skill", undefined, true);
    assert.throws(() => installedSkills(root), /Installed skill ref is not a valid skill ref/);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill ref is not a valid skill ref/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-ref-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", source: "0xmassi/webclaw-skill", ref: "0xmassi/webclaw-skill@beta-skill" });
    seed(root, [alpha, beta]);
    assert.deepEqual(installedSkills(root), [alpha, beta]);
    assert.deepEqual(findInstalledSkill(root, "beta-skill"), beta);
    const patched = updateInstalledSkill(root, "alpha-skill", { files: 7 });
    assert.equal(patched?.files, 7);
    assert.equal(patched?.ref, "acme/widgets@alpha-skill");
    assert.equal(installedSkills(root)[0]?.files, 7);
    assert.equal(removeInstalledSkill(root, "beta-skill"), true);
    assert.deepEqual(installedSkills(root).map(s => s.name), ["alpha-skill"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
