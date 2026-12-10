import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertInstalledSkillFiles, findInstalledSkill, installedSkills,
  removeInstalledSkill, skillRemoveBlocker, updateInstalledSkill,
  type InstalledSkill,
} from "./skill-registry.js";

// Installed skill files grading (gap found 2026-12-09,
// hourly run 19:04 EST, proven in that run's research):
// rowToInstalled graded only the stored name, source, and
// ref, so a stored files rode the fold ungraded while
// files IS the install's written-file count (the size
// fact served by the registry reads). Beside one clean
// install, records stored with files 0, -1, 42.5, 1000,
// "2", "many", null, true, {}, or [] all read back raw
// through installedSkills() unnamed, and a record stored
// with files absent read back with the field silently
// missing. The fold now grades every record beside the
// name, source, and ref grades, and the grade runs after
// the store touch closes - a shape failure is not a store
// failure, so no skill-installs-store-failed line is
// ledgered for it. The stored value never enters the
// error.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-installed-skill-files-shape-"));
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

/** Rewrite one stored files the way a pre-grade record
 *  or a hand edit of skill-installs.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonFiles(root: string, rowName: string, files: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.files; else rec.files = files;
    db.prepare("UPDATE skill_installs SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedFiles(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { files?: unknown }).files;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-installs-store-failed" }).length;
}

test("installed-skill-files-shape: the grade dies named on every files outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [0, -1, 42, 1000, 42.5, 1.5, Number.NaN, "2", "many", "", null, undefined, true, {}, []]) {
    assert.throws(
      () => assertInstalledSkillFiles(record({ files: bad as InstalledSkill["files"] })),
      /Installed skill files is not a valid file count/,
    );
  }
  for (const good of [1, 2, 9, 40, 41]) {
    assert.doesNotThrow(() => assertInstalledSkillFiles(record({ files: good })));
  }
  assert.throws(
    () => assertInstalledSkillFiles(record({ files: "987654" as unknown as InstalledSkill["files"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("installed-skill-files-shape: a poisoned files fails the registry read named, with no skill-installs-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill", ref: "acme/widgets@beta-skill" })]);
    poisonFiles(root, "beta-skill", 0);
    assert.throws(() => installedSkills(root), /Installed skill files is not a valid file count/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedFiles(root, "alpha-skill"), 2);
    assert.equal(storedFiles(root, "beta-skill"), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-files-shape: a poisoned files stops the registry naming doors named instead of naming a phantom registry", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonFiles(root, "alpha-skill", "many");
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill files is not a valid file count/);
    assert.throws(() => skillRemoveBlocker(root, "alpha-skill"), /Installed skill files is not a valid file count/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-files-shape: a poisoned files stops the single-row write doors named and patches or removes nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonFiles(root, "alpha-skill", -1);
    assert.throws(() => updateInstalledSkill(root, "alpha-skill", { files: 9 }), /Installed skill files is not a valid file count/);
    assert.throws(() => removeInstalledSkill(root, "alpha-skill"), /Installed skill files is not a valid file count/);
    assert.equal(storedFiles(root, "alpha-skill"), -1);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-files-shape: an absent files fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonFiles(root, "alpha-skill", undefined, true);
    assert.throws(() => installedSkills(root), /Installed skill files is not a valid file count/);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill files is not a valid file count/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-files-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", source: "0xmassi/webclaw-skill", ref: "0xmassi/webclaw-skill@beta-skill", files: 41 });
    seed(root, [alpha, beta]);
    assert.deepEqual(installedSkills(root), [alpha, beta]);
    assert.deepEqual(findInstalledSkill(root, "beta-skill"), beta);
    const patched = updateInstalledSkill(root, "alpha-skill", { files: 7 });
    assert.equal(patched?.files, 7);
    assert.equal(installedSkills(root)[0]?.files, 7);
    assert.equal(removeInstalledSkill(root, "beta-skill"), true);
    assert.deepEqual(installedSkills(root).map(s => s.name), ["alpha-skill"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
