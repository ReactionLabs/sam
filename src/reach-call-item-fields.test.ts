import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetReachCache, runReach } from "./reach.js";

// The reach call reader's item fields (2026-12-04,
// hourly run 04:04 EST): runReach graded the call
// envelope, the items array's object-ness, and the ok /
// error fields, but never the fields inside an item,
// while trimItem keys on exactly those fields - a
// string value is trimmed to ITEM_TEXT_CAP, and any
// other value was carried through verbatim, so a title
// carried as a number, a url carried as an object, and
// a numeric published_at all resolved as the channel's
// evidence, and a text carried as an object defeated
// both caps (trimItem never slices a non-string, and
// capResult's single-item slice only cuts a string
// text). A present, non-null title / url / author /
// published_at / text must now be a string, else
// BAD_OUTPUT data with the standing message. The
// legitimate shapes are pinned unmoved below.
const GOOD_CHANNELS = JSON.stringify({ channels: [{ id: "web", actions: ["search", "read"] }] });

function withCall<T>(callOut: string, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "sam-reach-item-fields-"));
  const bin = join(root, "agent-reach-stub.js");
  writeFileSync(bin, `
const a = process.argv.slice(2);
if (a[0] === "channels") { console.log(${JSON.stringify(GOOD_CHANNELS)}); }
else { console.log(${JSON.stringify(callOut)}); }
`);
  const env = { ...process.env, SAM_AGENT_REACH_BIN: bin };
  resetReachCache();
  return fn(env).finally(() => { rmSync(root, { recursive: true, force: true }); resetReachCache(); });
}

async function call(env: NodeJS.ProcessEnv) {
  return runReach({ channel: "web", action: "search", query: "q" }, env);
}

function assertBadOutput(result: Awaited<ReturnType<typeof call>>) {
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "BAD_OUTPUT");
  assert.equal(result.error?.message, "agent-reach returned an invalid response");
}

test("reach-call-item-fields: a title carried as a number dies as BAD_OUTPUT instead of resolving as evidence", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ title: 42, url: "https://example.com/a" }] }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-item-fields: a url carried as an object or an array dies as BAD_OUTPUT", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ title: "T", url: { href: "x" } }] }), async (env) => {
    assertBadOutput(await call(env));
  });
  await withCall(JSON.stringify({ ok: true, items: [{ title: "T", url: ["https://example.com/a"] }] }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-item-fields: an author or published_at carried as a number dies as BAD_OUTPUT", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ title: "T", author: 7 }] }), async (env) => {
    assertBadOutput(await call(env));
  });
  await withCall(JSON.stringify({ ok: true, items: [{ title: "T", published_at: 20261203 }] }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-item-fields: a text carried as an object dies as BAD_OUTPUT instead of defeating the caps", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ text: { blob: "x".repeat(5000) } }] }), async (env) => {
    assertBadOutput(await call(env));
  });
  await withCall(JSON.stringify({ ok: true, items: [{ title: "T", text: ["a", "b"] }] }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-item-fields: a misshapen field in a later item dies as BAD_OUTPUT, not just the first", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ title: "Good", url: "https://example.com/a" }, { title: "Also good" }, { title: 9 }] }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-item-fields: a full good item resolves exactly as before, trimmed fields and all", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ title: "Big story", url: "https://example.com/a", author: "AP", published_at: "2026-12-03", text: "body" }] }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, true);
    assert.deepEqual(result.items, [{ title: "Big story", url: "https://example.com/a", author: "AP", published_at: "2026-12-03", text: "body" }]);
  });
});

test("reach-call-item-fields: absent fields are simply not carried, and non-key fields keep being dropped", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ title: "Only a title", extra: "dropped", score: 3 }] }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, true);
    assert.deepEqual(result.items, [{ title: "Only a title" }]);
  });
});

test("reach-call-item-fields: a null field reads as before, not as invalid", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ title: "T", url: null }] }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, true);
    assert.deepEqual(result.items, [{ title: "T", url: null }]);
  });
});

test("reach-call-item-fields: an item with no carried fields keeps trimItem's JSON fallback", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{}] }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, true);
    assert.deepEqual(result.items, [{ text: "{}" }]);
  });
});

test("reach-call-item-fields: a long string text is still trimmed to the cap exactly as before", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ text: "y".repeat(5000) }] }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, true);
    const text = result.items?.[0].text;
    assert.equal(typeof text, "string");
    assert.ok((text as string).endsWith("…"));
    assert.ok((text as string).length < 5000);
  });
});

test("reach-call-item-fields: the ok:false error path never reads items and resolves as the channel's error unmoved", async () => {
  await withCall(JSON.stringify({ ok: false, error: { code: "NEED_LOGIN", message: "login required" }, items: [{ title: 42 }] }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "NEED_LOGIN");
    assert.equal(result.error?.message, "login required");
  });
});
