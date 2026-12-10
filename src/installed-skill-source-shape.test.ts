import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertInstalledSkillSource, findInstalledSkill, installedSkills,
  removeInstalledSkill, skillRemoveBlocker, updateInstalledSkill,
  type InstalledSkill,
} from "./skill-registry.js";

// Installed skill source grading (gap found 2026-12-09,
// hourly run 17:04 EST, proven in that run's research):
// rowToInstalled graded only the stored name, so a stored
// source rode the fold ungraded while source IS the
// install's provenance (the GitHub owner/repo it was
// fetched from, printed by the install / remove ledger
// summaries and served by the registry reads). Beside one
// clean install, records stored with source "", "acme",
// "acme/", "/widgets", "acme/widgets/extra",
// "ac.me/widgets", "a b/widgets", "acme/wid gets",
// "acme/widgets ", " acme/widgets", "acme//widgets", 42,
// null, true, {}, [], or 123.5 all read back raw through
// installedSkills() unnamed, and a record stored with
// source absent read back with the field silently
// missing. The fold now grades every record beside the
// name grade, and the grade runs after the store touch
// closes - a shape failure is not a store failure, so no
// skill-installs-store-failed line is ledgered for it.
// The stored value never enters the error.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-installed-skill-source-shape-"));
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

/** Rewrite one stored source the way a pre-grade record
 *  or a hand edit of skill-installs.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonSource(root: string, rowName: string, source: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.source; else rec.source = source;
    db.prepare("UPDATE skill_installs SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedSource(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { source?: unknown }).source;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-installs-store-failed" }).length;
}

test("installed-skill-source-shape: the grade dies named on every source outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", "acme", "acme/", "/widgets", "acme/widgets/extra", "ac.me/widgets", "a b/widgets", "acme/wid gets", "acme/widgets ", " acme/widgets", "acme//widgets", "acme/widgets@alpha-skill", 42, 0, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertInstalledSkillSource(record({ source: bad as InstalledSkill["source"] })),
      /Installed skill source is not a valid skill source/,
    );
  }
  for (const good of ["acme/widgets", "0xmassi/webclaw-skill", "a/b", "owner/repo.name", "owner/repo_name", "a-b_c/d.e-f_g", "owner/repo."]) {
    assert.doesNotThrow(() => assertInstalledSkillSource(record({ source: good })));
  }
  assert.throws(
    () => assertInstalledSkillSource(record({ source: "secret-owner/secret-repo/extra" as InstalledSkill["source"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-owner"),
  );
});

test("installed-skill-source-shape: a poisoned source fails the registry read named, with no skill-installs-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill", ref: "acme/widgets@beta-skill" })]);
    poisonSource(root, "beta-skill", "ac.me/widgets");
    assert.throws(() => installedSkills(root), /Installed skill source is not a valid skill source/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedSource(root, "alpha-skill"), "acme/widgets");
    assert.equal(storedSource(root, "beta-skill"), "ac.me/widgets");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-source-shape: a poisoned source stops the registry naming doors named instead of naming a phantom registry", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonSource(root, "alpha-skill", 42);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill source is not a valid skill source/);
    assert.throws(() => skillRemoveBlocker(root, "alpha-skill"), /Installed skill source is not a valid skill source/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-source-shape: a poisoned source stops the single-row write doors named and patches or removes nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonSource(root, "alpha-skill", "acme/widgets/extra");
    assert.throws(() => updateInstalledSkill(root, "alpha-skill", { files: 9 }), /Installed skill source is not a valid skill source/);
    assert.throws(() => removeInstalledSkill(root, "alpha-skill"), /Installed skill source is not a valid skill source/);
    assert.equal(storedSource(root, "alpha-skill"), "acme/widgets/extra");
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-source-shape: an absent source fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonSource(root, "alpha-skill", undefined, true);
    assert.throws(() => installedSkills(root), /Installed skill source is not a valid skill source/);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill source is not a valid skill source/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-source-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", source: "0xmassi/webclaw-skill", ref: "0xmassi/webclaw-skill@beta-skill" });
    seed(root, [alpha, beta]);
    assert.deepEqual(installedSkills(root), [alpha, beta]);
    assert.deepEqual(findInstalledSkill(root, "beta-skill"), beta);
    const patched = updateInstalledSkill(root, "alpha-skill", { files: 7 });
    assert.equal(patched?.files, 7);
    assert.equal(patched?.source, "acme/widgets");
    assert.equal(installedSkills(root)[0]?.files, 7);
    assert.equal(removeInstalledSkill(root, "beta-skill"), true);
    assert.deepEqual(installedSkills(root).map(s => s.name), ["alpha-skill"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
