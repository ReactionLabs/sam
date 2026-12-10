import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertInstalledSkillActor, findInstalledSkill, installedSkills,
  removeInstalledSkill, skillRemoveBlocker, updateInstalledSkill,
  type InstalledSkill,
} from "./skill-registry.js";

// Installed skill actor grading (gap found 2026-12-09,
// hourly run 21:04 EST, proven in that run's research):
// rowToInstalled graded only the stored name, source, ref,
// files, and installedAt, so a stored actor rode the fold
// ungraded while actor IS the install's attribution (who
// installed the skill, served by the registry reads).
// Beside one clean install, records stored with actor "",
// "Dip", "DIP", " sam", "sam ", "a b", "-bad", "9bad",
// "../escape", "a/b", "_bad", a 65-char string, 42, null,
// true, {}, [], or 123.5 all read back raw through
// installedSkills() unnamed, and a record stored with
// actor absent read back with the field silently missing.
// The fold now grades every record beside the name,
// source, ref, files, and installedAt grades, and the
// grade runs after the store touch closes - a shape
// failure is not a store failure, so no
// skill-installs-store-failed line is ledgered for it.
// The stored value never enters the error. This is the
// skill installs registry grading series' sixth and
// final field; grading it closes the series.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-installed-skill-actor-shape-"));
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

/** Rewrite one stored actor the way a pre-grade record
 *  or a hand edit of skill-installs.db leaves it (the
 *  data payload only; the row key stays the clean name,
 *  the fold's own seam). */
function poisonActor(root: string, rowName: string, actor: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete rec.actor; else rec.actor = actor;
    db.prepare("UPDATE skill_installs SET data=? WHERE name=?").run(JSON.stringify(rec), rowName);
  } finally { db.close(); }
}

function storedActor(root: string, rowName: string): unknown {
  const db = openDatabase(join(root, ".sam", "skill-installs.db"));
  try {
    const row = db.prepare("SELECT data FROM skill_installs WHERE name=?").get(rowName) as { data: string };
    return (JSON.parse(row.data) as { actor?: unknown }).actor;
  } finally { db.close(); }
}

function storeFailedLines(root: string): number {
  return readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "skill-installs-store-failed" }).length;
}

test("installed-skill-actor-shape: the grade dies named on every actor outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", "Dip", "DIP", " sam", "sam ", "a b", "-bad", "9bad", "../escape", "a/b", "_bad", "a".repeat(65), 42, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertInstalledSkillActor(record({ actor: bad as InstalledSkill["actor"] })),
      /Installed skill actor is not a valid actor/,
    );
  }
  for (const good of ["dip", "sam", "operator", "second-shift", "a".repeat(64), "trading.bot_1"]) {
    assert.doesNotThrow(() => assertInstalledSkillActor(record({ actor: good })));
  }
  assert.throws(
    () => assertInstalledSkillActor(record({ actor: "../secret-actor-987654" as InstalledSkill["actor"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654"),
  );
});

test("installed-skill-actor-shape: a poisoned actor fails the registry read named, with no skill-installs-store-failed line", () => {
  const root = scratch();
  try {
    seed(root, [record(), record({ name: "beta-skill", ref: "acme/widgets@beta-skill" })]);
    poisonActor(root, "beta-skill", "Dip");
    assert.throws(() => installedSkills(root), /Installed skill actor is not a valid actor/);
    assert.equal(storeFailedLines(root), 0);
    assert.equal(storedActor(root, "alpha-skill"), "dip");
    assert.equal(storedActor(root, "beta-skill"), "Dip");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-actor-shape: a poisoned actor stops the registry naming doors named instead of naming a phantom registry", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonActor(root, "alpha-skill", 42);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill actor is not a valid actor/);
    assert.throws(() => skillRemoveBlocker(root, "alpha-skill"), /Installed skill actor is not a valid actor/);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-actor-shape: a poisoned actor stops the single-row write doors named and patches or removes nothing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonActor(root, "alpha-skill", null);
    assert.throws(() => updateInstalledSkill(root, "alpha-skill", { files: 9 }), /Installed skill actor is not a valid actor/);
    assert.throws(() => removeInstalledSkill(root, "alpha-skill"), /Installed skill actor is not a valid actor/);
    assert.equal(storedActor(root, "alpha-skill"), null);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-actor-shape: an absent actor fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seed(root, [record()]);
    poisonActor(root, "alpha-skill", undefined, true);
    assert.throws(() => installedSkills(root), /Installed skill actor is not a valid actor/);
    assert.throws(() => findInstalledSkill(root, "alpha-skill"), /Installed skill actor is not a valid actor/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("installed-skill-actor-shape: a clean registry reads back exactly and round-trips its writes", () => {
  const root = scratch();
  try {
    const alpha = record();
    const beta = record({ name: "beta-skill", source: "0xmassi/webclaw-skill", ref: "0xmassi/webclaw-skill@beta-skill", actor: "operator" });
    seed(root, [alpha, beta]);
    assert.deepEqual(installedSkills(root), [alpha, beta]);
    assert.deepEqual(findInstalledSkill(root, "beta-skill"), beta);
    const patched = updateInstalledSkill(root, "alpha-skill", { files: 7 });
    assert.equal(patched?.actor, "dip");
    assert.equal(installedSkills(root)[0]?.actor, "dip");
    assert.equal(removeInstalledSkill(root, "beta-skill"), true);
    assert.deepEqual(installedSkills(root).map(s => s.name), ["alpha-skill"]);
    assert.equal(storeFailedLines(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
