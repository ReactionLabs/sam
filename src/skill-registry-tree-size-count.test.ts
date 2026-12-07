import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSkillRef, installSkill } from "./skill-registry.js";

// The skill tree reader's entry size VALUE shape
// (2026-12-04, hourly run 08:04 EST): the 22:04 grading
// stopped at typeof number, while installSkill keys its
// per-file cap on that count - a size carried as 40.9 or
// -5 resolved as that byte count, and one carried as
// 9007199254740993 resolved silently rounded to
// 9007199254740992, so the cap comparison ran against a
// number the payload never stated. A present, non-null
// size must now be a non-negative safe integer under the
// standing named error. The legitimate shapes are pinned
// unmoved below.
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

async function expectInvalid(name: string, rawBody: string): Promise<void> {
  treeBody = rawBody;
  await assert.rejects(() => scanSkillRef("acme/widgets"), (e: unknown) => {
    assert.ok(e instanceof Error, name);
    assert.ok(!(e instanceof TypeError), name + " must not be a raw TypeError");
    assert.equal(e.message, "Registry returned an invalid response", name);
    return true;
  });
}

test("a fractional entry size throws the named invalid-response error, not a byte count of 40.9", async () => {
  await expectInvalid("fractional size", JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: 40.9 }] }));
});

test("a negative entry size throws the named invalid-response error, not a byte count of -5", async () => {
  await expectInvalid("negative size", JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: -5 }] }));
});

test("an unsafe entry size throws the named invalid-response error, not a silently rounded count", async () => {
  await expectInvalid("unsafe size", "{\"tree\":[{\"path\":\"SKILL.md\",\"type\":\"blob\",\"mode\":\"100644\",\"size\":40},{\"path\":\"ref.txt\",\"type\":\"blob\",\"mode\":\"100644\",\"size\":9007199254740993}]}");
});

test("a fractional size just under the per-file cap throws the named invalid-response error instead of riding the cap comparison", async () => {
  await expectInvalid("fractional under cap", JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: 262143.5 }] }));
});

test("a misshapen size on the SKILL.md entry itself throws the named invalid-response error", async () => {
  await expectInvalid("misshapen skill entry", JSON.stringify({ tree: [{ ...GOOD, size: 1.5 }] }));
});

test("a good entry with a zero size still resolves", async () => {
  treeBody = JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: 0 }] });
  assert.deepEqual(await scanSkillRef("acme/widgets"), []);
});

test("a good entry with an absent size still resolves", async () => {
  treeBody = JSON.stringify({ tree: [{ path: "SKILL.md", type: "blob" }] });
  assert.deepEqual(await scanSkillRef("acme/widgets"), []);
});

test("a good entry with a null size still resolves on the standing default", async () => {
  treeBody = JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: null }] });
  assert.deepEqual(await scanSkillRef("acme/widgets"), []);
});

test("a numeric oversize still reads too large at install and writes nothing for it", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-tree-size-count-"));
  treeBody = JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: 999999 }] });
  const res = await installSkill(root, "acme/widgets", { actor: "test" });
  assert.deepEqual(res.skipped, ["demo: ref.txt (too large)"]);
  assert.equal(existsSync(join(root, ".agents", "skills", "demo", "ref.txt")), false);
});

test("a good side file still installs", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-tree-size-count-"));
  treeBody = JSON.stringify({ tree: [GOOD, { path: "ref.txt", type: "blob", mode: "100644", size: 40 }] });
  const res = await installSkill(root, "acme/widgets", { actor: "test" });
  assert.deepEqual(res.skipped, []);
  assert.equal(existsSync(join(root, ".agents", "skills", "demo", "ref.txt")), true);
});
