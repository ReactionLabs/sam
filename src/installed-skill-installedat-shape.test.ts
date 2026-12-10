import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertInstalledSkillInstalledAt, findInstalledSkill, installedSkills,
  removeInstalledSkill, skillRemoveBlocker, updateInstalledSkill,
  type InstalledSkill,
} from "./skill-registry.js";

// Installed skill installedAt grading (gap found 2026-12-09,
// hourly run 20:04 EST, proven in that run's research):
// rowToInstalled graded only the stored name, source, ref,
// and files, so a stored installedAt rode the fold ungraded
// while installedAt IS the install's birth stamp (the
// install date served by the registry reads and rendered by
// the dashboard). Beside one clean install, records stored
// with installedAt 42, "", "not-a-date", null, true, {},
// [], 123.5, or "2026-13-45T99:99:99.999Z" all read back raw
// through installedSkills() unnamed, and a record stored
// with installedAt absent read back with the field silently
// missing. The fold now grades every record beside the
// name, source, ref, and files grades, and the grade runs
// after the store touch closes - a shape failure is not a
// store failure, so no skill-installs-store-failed line is
// ledgered for it. The stored value never enters the error.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-installed-skill-installedat-shape-"));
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

/** Rewrite one stored installedAt the way a pre-grade record
 *  or a hand edit of skill-installs.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonInstalledAt(root: string, rowName: string, installedAt: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.installedAt; else rec.installedAt = installedAt;
    db.prepare("UPDATE skill_installs SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedInstalledAt(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { installedAt?: unknown }).installedAt;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-installs-store-failed" }).length;
}

test("installed-skill-installedat-shape: the grade dies named on every installedAt outside the writers' shape, and never carries the stored value", () => {
  for (const bad of [42, "", "not-a-date", "2026-13-45T99:99:99.999Z", null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertInstalledSkillInstalledAt(record({ installedAt: bad as InstalledSkill["installedAt"] })),
      /Installed skill installedAt is not a valid timestamp/,
    );
  }
  for (const good of ["2026-11-10T13:13:29.115Z", "2026-11-01T00:00:00Z", "2026-12-09"]) {
    assert.doesNotThrow(() => assertInstalledSkillInstalledAt(record({ installedAt: good })));
  }
  assert.throws(
    () => assertInstalledSkillInstalledAt(record({ installedAt: "not-a-date-987654" as InstalledSkill["installedAt"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("installed-skill-installedat-shape: a poisoned installedAt fails the registry read named, with no skill-installs-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill", ref: "acme/widgets@beta-skill" })]);
    poisonInstalledAt(root, "beta-skill", "not-a-date");
    assert.throws(() => installedSkills(root), /Installed skill installedAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedInstalledAt(root, "alpha-skill"), "2026-11-10T13:13:29.115Z");
    assert.equal(storedInstalledAt(root, "beta-skill"), "not-a-date");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-installedat-shape: a poisoned installedAt stops the registry naming doors named instead of naming a phantom registry", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonInstalledAt(root, "alpha-skill", 42);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill installedAt is not a valid timestamp/);
    assert.throws(() => skillRemoveBlocker(root, "alpha-skill"), /Installed skill installedAt is not a valid timestamp/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-installedat-shape: a poisoned installedAt stops the single-row write doors named and patches or removes nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonInstalledAt(root, "alpha-skill", null);
    assert.throws(() => updateInstalledSkill(root, "alpha-skill", { files: 9 }), /Installed skill installedAt is not a valid timestamp/);
    assert.throws(() => removeInstalledSkill(root, "alpha-skill"), /Installed skill installedAt is not a valid timestamp/);
    assert.equal(storedInstalledAt(root, "alpha-skill"), null);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-installedat-shape: an absent installedAt fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonInstalledAt(root, "alpha-skill", undefined, true);
    assert.throws(() => installedSkills(root), /Installed skill installedAt is not a valid timestamp/);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill installedAt is not a valid timestamp/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-installedat-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", source: "0xmassi/webclaw-skill", ref: "0xmassi/webclaw-skill@beta-skill", installedAt: "2026-11-01T00:00:00Z" });
    seed(root, [alpha, beta]);
    assert.deepEqual(installedSkills(root), [alpha, beta]);
    assert.deepEqual(findInstalledSkill(root, "beta-skill"), beta);
    const patched = updateInstalledSkill(root, "alpha-skill", { files: 7 });
    assert.equal(patched?.installedAt, "2026-11-10T13:13:29.115Z");
    assert.equal(installedSkills(root)[0]?.installedAt, "2026-11-10T13:13:29.115Z");
    assert.equal(removeInstalledSkill(root, "beta-skill"), true);
    assert.deepEqual(installedSkills(root).map(s => s.name), ["alpha-skill"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
