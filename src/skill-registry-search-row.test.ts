import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { searchSkillRegistry } from "./skill-registry.js";

// The skill search reader's row-field shapes (2026-12-03,
// hourly run 19:04 EST): the 10:04 grading stopped at
// plain-object rows, so the reader's String(...) coercion
// folded a numeric name into a skill named "42", an object
// name or source into "[object Object]", an array id into
// "a,b", and a numeric skillId into a composed installRef
// for a skill that does not exist, while a string installs
// count silently read 0. Every field the reader keys on is
// now graded under the standing named error. The legitimate
// shapes are pinned unmoved below.
const realFetch = globalThis.fetch;
let body = "";
before(() => {
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

const goodRow = { id: "s1", source: "acme/widgets", skillId: "gadget", name: "Gadget", installs: 12 };

async function expectInvalid(name: string, row: unknown): Promise<void> {
  body = JSON.stringify({ skills: [row] });
  await assert.rejects(() => searchSkillRegistry("gadget"), (e: unknown) => {
    assert.ok(e instanceof Error, name);
    assert.ok(!(e instanceof TypeError), name + " must not be a raw TypeError");
    assert.equal(e.message, "Registry returned an invalid response", name);
    return true;
  });
}

test("a search row with a numeric name throws the named invalid-response error, not a skill named 42", async () => {
  await expectInvalid("numeric name", { ...goodRow, name: 42 });
});

test("a search row with an object name throws the named invalid-response error, not [object Object]", async () => {
  await expectInvalid("object name", { ...goodRow, name: { x: 1 } });
});

test("a search row with an object source throws the named invalid-response error", async () => {
  await expectInvalid("object source", { ...goodRow, source: { x: 1 } });
});

test("a search row with a numeric skillId throws the named invalid-response error instead of composing a bogus installRef", async () => {
  await expectInvalid("numeric skillId", { ...goodRow, skillId: 42 });
});

test("a search row with an array id throws the named invalid-response error, not a comma-joined id", async () => {
  await expectInvalid("array id", { ...goodRow, id: ["a", "b"] });
});

test("a search row with a string installs count throws the named invalid-response error, not a silent zero", async () => {
  await expectInvalid("string installs", { ...goodRow, installs: "12" });
});

test("a misshapen row beside a good one still throws the named invalid-response error", async () => {
  body = JSON.stringify({ skills: [goodRow, { ...goodRow, id: "s2", name: true }] });
  await assert.rejects(() => searchSkillRegistry("gadget"), /Registry returned an invalid response/);
});

test("a full good row still resolves with its composed installRef", async () => {
  body = JSON.stringify({ skills: [goodRow] });
  const out = await searchSkillRegistry("gadget");
  assert.deepEqual(out, [{ id: "s1", source: "acme/widgets", skillId: "gadget", name: "Gadget", installs: 12, installRef: "acme/widgets@gadget" }]);
});

test("a sparse row with null fields still filters out on the standing defaults", async () => {
  body = JSON.stringify({ skills: [{ id: null, source: null, skillId: null, name: null, installs: null }] });
  const out = await searchSkillRegistry("gadget");
  assert.deepEqual(out, []);
});

test("a row with absent fields still filters out", async () => {
  body = JSON.stringify({ skills: [{}] });
  const out = await searchSkillRegistry("gadget");
  assert.deepEqual(out, []);
});

test("a non-GitHub source row still resolves with a null installRef", async () => {
  body = JSON.stringify({ skills: [{ ...goodRow, source: "skills.volces.com" }] });
  const out = await searchSkillRegistry("gadget");
  assert.equal(out.length, 1);
  assert.equal(out[0]!.installRef, null);
});
