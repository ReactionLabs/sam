import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { scanSkillRef } from "./skill-registry.js";

// The skill tree reader's entry-field shapes (2026-12-03,
// hourly run 18:04 EST): the 10:04 grading stopped at
// plain-object tree entries, so an entry whose path was a
// number, null, or absent died on a raw TypeError inside
// the SKILL.md filter, and an entry whose type was not a
// string was silently filtered out and read as an absent
// skill. Every entry's path and type are now graded as
// non-empty strings under the standing named error. The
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

async function expectInvalid(name: string, tree: unknown): Promise<void> {
  treeBody = JSON.stringify({ tree });
  await assert.rejects(() => scanSkillRef("acme/widgets"), (e: unknown) => {
    assert.ok(e instanceof Error, name);
    assert.ok(!(e instanceof TypeError), name + " must not be a raw TypeError");
    assert.equal(e.message, "Registry returned an invalid response", name);
    return true;
  });
}

test("a tree entry with a numeric path throws the named invalid-response error, not a raw TypeError", async () => {
  await expectInvalid("numeric path", [{ path: 42, type: "blob" }]);
});

test("a tree entry with a null path throws the named invalid-response error, not a raw TypeError", async () => {
  await expectInvalid("null path", [{ path: null, type: "blob" }]);
});

test("a tree entry with no path throws the named invalid-response error, not a raw TypeError", async () => {
  await expectInvalid("missing path", [{ type: "blob" }]);
});

test("a tree entry with an empty path throws the named invalid-response error", async () => {
  await expectInvalid("empty path", [{ path: "", type: "blob" }]);
});

test("a tree entry with a numeric type throws the named invalid-response error instead of a false No SKILL.md", async () => {
  await expectInvalid("numeric type", [{ path: "SKILL.md", type: 42 }]);
});

test("a tree entry with no type throws the named invalid-response error", async () => {
  await expectInvalid("missing type", [{ path: "SKILL.md" }]);
});

test("a misshapen entry beside a good one still throws the named invalid-response error", async () => {
  await expectInvalid("mixed entries", [{ path: "SKILL.md", type: "blob" }, { path: 7, type: "blob" }]);
});

test("a good SKILL.md blob entry still resolves", async () => {
  treeBody = JSON.stringify({ tree: [{ path: "SKILL.md", type: "blob" }] });
  const hits = await scanSkillRef("acme/widgets");
  assert.deepEqual(hits, []);
});

test("a tree-type entry still filters out as no SKILL.md, now provably about a well-formed entry", async () => {
  treeBody = JSON.stringify({ tree: [{ path: "docs", type: "tree" }] });
  await assert.rejects(() => scanSkillRef("acme/widgets"), /No SKILL\.md found in acme\/widgets/);
});
