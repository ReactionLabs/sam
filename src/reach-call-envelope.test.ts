import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetReachCache, runReach } from "./reach.js";

// The reach call reader's envelope fields (2026-12-03,
// hourly run 21:04 EST): runReach graded the call body, its
// items, and the error field's object-ness (09:04 run) but
// never the fields it keys on, so an ok carried as a string
// or a number beside valid items silently read as the
// channel's own FAILED verdict, an error code carried as a
// number was silently rewritten to "FAILED" (the channel's
// own code, the field stop-codes ride, lost), and numeric
// message / hint fields were silently dropped. A present,
// non-null ok must now be a boolean and a present, non-null
// error code / message / hint must be a string, else
// BAD_OUTPUT data with the standing message. The legitimate
// shapes are pinned unmoved below.
const GOOD_CHANNELS = JSON.stringify({ channels: [{ id: "web", actions: ["search", "read"] }] });

function withCall<T>(callOut: string, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "sam-reach-call-env-"));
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

test("reach-call-envelope: an ok carried as a string dies as BAD_OUTPUT instead of reading as the channel's FAILED verdict", async () => {
  await withCall(JSON.stringify({ ok: "yes", items: [{ title: "T" }] }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-envelope: an ok carried as a number or an object dies as BAD_OUTPUT", async () => {
  await withCall(JSON.stringify({ ok: 1, items: [{ title: "T" }] }), async (env) => {
    assertBadOutput(await call(env));
  });
  await withCall(JSON.stringify({ ok: {}, items: [] }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-envelope: an error code carried as a number dies as BAD_OUTPUT instead of being rewritten to FAILED", async () => {
  await withCall(JSON.stringify({ ok: false, error: { code: 42, message: "m", hint: "h" } }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-envelope: an error message or hint carried as a number dies as BAD_OUTPUT instead of being dropped", async () => {
  await withCall(JSON.stringify({ ok: false, error: { code: "NEED_LOGIN", message: 42 } }), async (env) => {
    assertBadOutput(await call(env));
  });
  await withCall(JSON.stringify({ ok: false, error: { code: "NEED_LOGIN", hint: 7 } }), async (env) => {
    assertBadOutput(await call(env));
  });
});

test("reach-call-envelope: a good ok:true body with items resolves exactly as before", async () => {
  await withCall(JSON.stringify({ ok: true, items: [{ title: "Big story", url: "https://example.com/a" }] }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, true);
    assert.equal(result.items?.[0].title, "Big story");
  });
});

test("reach-call-envelope: a good channel error resolves as data with its code, message, and hint unmoved", async () => {
  await withCall(JSON.stringify({ ok: false, error: { code: "NEED_LOGIN", message: "login required", hint: "the user logs in themselves" } }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, false);
    assert.deepEqual(result.error, { code: "NEED_LOGIN", message: "login required", hint: "the user logs in themselves" });
  });
});

test("reach-call-envelope: ok:false with no error field still reads FAILED, and an ok body with no items still reads empty", async () => {
  await withCall(JSON.stringify({ ok: false }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "FAILED");
  });
  await withCall(JSON.stringify({ ok: true }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, true);
    assert.deepEqual(result.items, []);
  });
});

test("reach-call-envelope: an absent ok still falls to the error path, and a null ok or null error fields read as absent, not invalid", async () => {
  await withCall(JSON.stringify({ error: { code: "RATE_LIMITED", message: "slow down" } }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "RATE_LIMITED");
  });
  await withCall(JSON.stringify({ ok: null, error: { code: null, message: null, hint: null } }), async (env) => {
    const result = await call(env);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "FAILED");
    assert.equal(result.error?.message, undefined);
    assert.equal(result.error?.hint, undefined);
  });
});
