import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchSkillRegistry, scanSkillRef } from "./skill-registry.js";

// The skill registry readers' failure shapes (2026-12-03,
// hourly run 10:04 EST): getJson graded nothing it parsed, so
// a JSON null body threw a raw TypeError off the search and
// tree readers, misshapen and error payloads folded to a
// false empty search, and a GitHub error payload on the tree
// route misread as "No SKILL.md found". A parsed body that
// is not a plain object, a present field of the wrong type,
// a non-object entry, and a search error payload now die on
// the named invalid-response error. The legitimate shapes
// are pinned unmoved below.
const realFetch = globalThis.fetch;
let body = "";
before(() => {
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });
function ws(): string { return mkdtempSync(join(tmpdir(), "sam-skillreg-resp-")); }
void ws;

test("a JSON null search body throws the named invalid-response error, not a raw TypeError", async () => {
  body = "null";
  await assert.rejects(() => searchSkillRegistry("alpha"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.ok(!(e instanceof TypeError));
    assert.equal(e.message, "Registry returned an invalid response");
    return true;
  });
});

test("a JSON array search body throws the invalid-response error instead of resolving empty", async () => {
  body = "[]";
  await assert.rejects(() => searchSkillRegistry("alpha"), /Registry returned an invalid response/);
});

test("a skills field that is not an array throws the invalid-response error", async () => {
  body = JSON.stringify({ skills: "nope" });
  await assert.rejects(() => searchSkillRegistry("alpha"), /Registry returned an invalid response/);
});

test("a null search entry throws the invalid-response error, not a raw TypeError", async () => {
  body = JSON.stringify({ skills: [null] });
  await assert.rejects(() => searchSkillRegistry("alpha"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.ok(!(e instanceof TypeError));
    assert.equal(e.message, "Registry returned an invalid response");
    return true;
  });
});

test("a search error payload throws the invalid-response error and carries no payload text", async () => {
  body = JSON.stringify({ error: { message: "bad marker-789" } });
  await assert.rejects(() => searchSkillRegistry("alpha"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.equal(e.message, "Registry returned an invalid response");
    assert.ok(!e.message.includes("marker-789"));
    return true;
  });
});

test("a JSON null tree body throws the named invalid-response error, not a raw TypeError", async () => {
  body = "null";
  await assert.rejects(() => scanSkillRef("acme/widgets"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.ok(!(e instanceof TypeError));
    assert.equal(e.message, "Registry returned an invalid response");
    return true;
  });
});

test("a GitHub error payload on the tree route throws invalid-response, not a false No SKILL.md", async () => {
  body = JSON.stringify({ message: "API rate limit exceeded marker-321" });
  await assert.rejects(() => scanSkillRef("acme/widgets"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.equal(e.message, "Registry returned an invalid response");
    assert.ok(!e.message.includes("marker-321"));
    return true;
  });
});

test("a tree field that is not an array throws the invalid-response error", async () => {
  body = JSON.stringify({ tree: "nope" });
  await assert.rejects(() => scanSkillRef("acme/widgets"), /Registry returned an invalid response/);
});

test("a null tree entry throws the invalid-response error, not a raw TypeError", async () => {
  body = JSON.stringify({ tree: [null] });
  await assert.rejects(() => scanSkillRef("acme/widgets"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.ok(!(e instanceof TypeError));
    assert.equal(e.message, "Registry returned an invalid response");
    return true;
  });
});

test("legitimate shapes stay legitimate: a good search reads back and a payload with no skills field reads as no results", async () => {
  body = JSON.stringify({ skills: [{ id: "acme/widgets/alpha-skill", source: "acme/widgets", skillId: "alpha-skill", name: "alpha-skill", installs: 42 }] });
  const results = await searchSkillRegistry("alpha");
  assert.equal(results.length, 1);
  assert.equal(results[0].installRef, "acme/widgets@alpha-skill");
  assert.equal(results[0].installs, 42);
  body = JSON.stringify({});
  assert.deepEqual(await searchSkillRegistry("alpha"), []);
  body = JSON.stringify({ skills: [] });
  assert.deepEqual(await searchSkillRegistry("alpha"), []);
});
