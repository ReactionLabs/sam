import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSkillRef, installSkill } from "./skill-registry.js";

// The skill tree reader's remaining field shapes
// (2026-12-03, hourly run 22:04 EST): the 10:04/18:04
// grading covered the tree body, its entries, and every
// entry's path and type, but never the fields install
// keys on next - the body's truncated flag (the
// too-large branch condition), and each entry's mode
// (read by equality for the symlink refusal) and size
// (read behind a typeof guard for the per-file cap). A
// truncated carried as the string "false" falsely read
// a complete tree as too large, a numeric mode 120000
// silently bypassed the symlink refusal and was written
// as a regular file, and a string size silently
// bypassed the per-file cap. Every present, non-null
// truncated must now be a boolean, mode a string, and
// size a number, under the standing named error. The
// legitimate shapes are pinned unmoved below.
const realFetch = globalThis.fetch;
let treeBody = "";
before(() => {
  globalThis.fetch = (async (url: unknown) => {
    if (String(url).includes("trees")) return new Response(treeBody, { status: 200, headers: { "Content-Type": "application/json" } });
    return new Response("---\nname: demo\ndescription: demo skill\n---\nbody", { status: 200 });
  }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

const GOOD = { path: "SKILL.md", type: "blob", mode: "100644", size: 40 };

async function expectInvalid(name: string, body: unknown): Promise<void> {
  treeBody = JSON.stringify(body);
  await assert.rejects(() => scanSkillRef("acme/widgets"), (e: unknown) => {
    assert.ok(e instanceof Error, name);
    assert.equal(e.message, "Registry returned an invalid response", name);
    return true;
  });
}

test("a truncated flag carried as the string 'false' throws the named invalid-response error, not the too-large refusal", async () => {
  await expectInvalid("string truncated", { truncated: "false", tree: [GOOD] });
});

test("a truncated flag carried as a number throws the named invalid-response error", async () => {
  await expectInvalid("numeric truncated", { truncated: 1, tree: [GOOD] });
});

test("an entry mode carried as a number throws the named invalid-response error instead of bypassing the symlink refusal", async () => {
  await expectInvalid("numeric mode", { tree: [GOOD, { path: "ref.txt", type: "blob", mode: 120000, size: 40 }] });
});

test("an entry size carried as a string throws the named invalid-response error instead of bypassing the per-file cap", async () => {
  await expectInvalid("string size", { tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: "999999" }] });
});

test("a misshapen mode beside a good entry still throws the named invalid-response error", async () => {
  await expectInvalid("mixed mode", { tree: [GOOD, { path: "ref.txt", type: "blob", mode: true, size: 40 }] });
});

test("truncated:true still refuses as too large, now provably about a well-formed flag", async () => {
  treeBody = JSON.stringify({ truncated: true, tree: [GOOD] });
  await assert.rejects(() => scanSkillRef("acme/widgets"), /Repository tree too large to install safely/);
});

test("a good entry with string mode and numeric size still resolves", async () => {
  treeBody = JSON.stringify({ truncated: false, tree: [GOOD] });
  assert.deepEqual(await scanSkillRef("acme/widgets"), []);
});

test("an entry with absent mode and size still resolves", async () => {
  treeBody = JSON.stringify({ tree: [{ path: "SKILL.md", type: "blob" }] });
  assert.deepEqual(await scanSkillRef("acme/widgets"), []);
});

test("a string '120000' mode still refuses the symlink at install and writes nothing for it", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-tree-fields-"));
  treeBody = JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "120000", size: 40 }] });
  const res = await installSkill(root, "acme/widgets", { actor: "test" });
  assert.deepEqual(res.skipped, ["demo: ref.txt (symlink refused)"]);
  assert.equal(existsSync(join(root, ".agents", "skills", "demo", "ref.txt")), false);
});

test("a numeric oversize still reads too large at install and writes nothing for it", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-tree-fields-"));
  treeBody = JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: 999999 }] });
  const res = await installSkill(root, "acme/widgets", { actor: "test" });
  assert.deepEqual(res.skipped, ["demo: ref.txt (too large)"]);
  assert.equal(existsSync(join(root, ".agents", "skills", "demo", "ref.txt")), false);
});

test("a good side file still installs", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-tree-fields-"));
  treeBody = JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: 40 }] });
  const res = await installSkill(root, "acme/widgets", { actor: "test" });
  assert.deepEqual(res.skipped, []);
  assert.equal(existsSync(join(root, ".agents", "skills", "demo", "ref.txt")), true);
});
