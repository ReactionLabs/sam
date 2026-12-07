import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { searchSkillRegistry } from "./skill-registry.js";

// The skill search reader's installs count shape
// (2026-12-04, hourly run 07:04 EST): the 19:04 grading
// stopped at typeof number, while the returned count is
// the evidence the model ranks by (the sam_search_skills
// description says to prefer the highest-installs
// result) - an installs carried as 42.9 or -5 resolved
// as that count, and one carried as 9007199254740993
// resolved silently rounded to 9007199254740992, counts
// that cannot exist presented as the registry's stated
// popularity. A present, non-null installs must now be
// a non-negative safe integer under the standing named
// error. The legitimate shapes are pinned unmoved below.
const realFetch = globalThis.fetch;
let body = "";
before(() => {
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

const goodRow = { id: "s1", source: "acme/widgets", skillId: "gadget", name: "Gadget", installs: 12 };

async function expectInvalid(name: string, rawBody: string): Promise<void> {
  body = rawBody;
  await assert.rejects(() => searchSkillRegistry("gadget"), (e: unknown) => {
    assert.ok(e instanceof Error, name);
    assert.ok(!(e instanceof TypeError), name + " must not be a raw TypeError");
    assert.equal(e.message, "Registry returned an invalid response", name);
    return true;
  });
}

test("a fractional installs count throws the named invalid-response error, not a count of 42.9", async () => {
  await expectInvalid("fractional installs", JSON.stringify({ skills: [{ ...goodRow, installs: 42.9 }] }));
});

test("a negative installs count throws the named invalid-response error, not a count of -5", async () => {
  await expectInvalid("negative installs", JSON.stringify({ skills: [{ ...goodRow, installs: -5 }] }));
});

test("an unsafe installs count throws the named invalid-response error, not a silently rounded count", async () => {
  await expectInvalid("unsafe installs", "{\"skills\":[{\"id\":\"s1\",\"source\":\"acme/widgets\",\"skillId\":\"gadget\",\"name\":\"Gadget\",\"installs\":9007199254740993}]}");
});

test("a misshapen installs count beside a good row still throws the named invalid-response error", async () => {
  await expectInvalid("misshapen beside good", JSON.stringify({ skills: [goodRow, { ...goodRow, id: "s2", installs: 1.5 }] }));
});

test("a full good row still resolves with its installs count and composed installRef", async () => {
  body = JSON.stringify({ skills: [goodRow] });
  const out = await searchSkillRegistry("gadget");
  assert.deepEqual(out, [{ id: "s1", source: "acme/widgets", skillId: "gadget", name: "Gadget", installs: 12, installRef: "acme/widgets@gadget" }]);
});

test("a zero installs count still resolves as zero", async () => {
  body = JSON.stringify({ skills: [{ ...goodRow, installs: 0 }] });
  const out = await searchSkillRegistry("gadget");
  assert.equal(out.length, 1);
  assert.equal(out[0]!.installs, 0);
});

test("a null installs count still reads as zero on the standing default", async () => {
  body = JSON.stringify({ skills: [{ ...goodRow, installs: null }] });
  const out = await searchSkillRegistry("gadget");
  assert.equal(out.length, 1);
  assert.equal(out[0]!.installs, 0);
});

test("an absent installs count still reads as zero on the standing default", async () => {
  const { installs: _dropped, ...noInstalls } = goodRow;
  body = JSON.stringify({ skills: [noInstalls] });
  const out = await searchSkillRegistry("gadget");
  assert.equal(out.length, 1);
  assert.equal(out[0]!.installs, 0);
});
