import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listReachChannels, resetReachCache, runReach } from "./reach.js";

// The reach readers' failure shapes (2026-12-03, hourly run
// 09:04 EST): both agent-reach readers grade the parsed shape
// before reading it. The channels reader dies on the named
// invalid-response error for a parsed-but-misshapen body
// (never a raw TypeError, never an honest empty registry),
// and the call reader answers BAD_OUTPUT data for the same
// class (reach errors are data by design, never a throw),
// with no slice of the CLI's stdout in any message. The
// legitimate shapes are pinned unmoved below.
const GOOD_CHANNELS = JSON.stringify({ channels: [{ id: "web", actions: ["search", "read"] }] });
const GOOD_CALL = JSON.stringify({ ok: true, items: [{ title: "Big story", url: "https://example.com/a", text: "Something happened." }] });

function stubBin(root: string, name: string, channelsOut: string, callOut: string): string {
  const path = join(root, name);
  writeFileSync(path, `
const a = process.argv.slice(2);
if (a[0] === "channels") { console.log(${JSON.stringify(channelsOut)}); }
else { console.log(${JSON.stringify(callOut)}); }
`);
  return path;
}

function withStub<T>(channelsOut: string, callOut: string, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "sam-reach-resp-"));
  const env = { ...process.env, SAM_AGENT_REACH_BIN: stubBin(root, "agent-reach-stub.js", channelsOut, callOut) };
  resetReachCache();
  return fn(env).finally(() => { rmSync(root, { recursive: true, force: true }); resetReachCache(); });
}

test("reach-response: a channels body of JSON null dies on the named invalid-response error, not a raw TypeError", async () => {
  await withStub("null", GOOD_CALL, async (env) => {
    await assert.rejects(
      () => listReachChannels(env),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.ok(!(e instanceof TypeError));
        assert.equal(e.message, "agent-reach channels returned an invalid response");
        return true;
      },
    );
  });
});

test("reach-response: a channels body that is a bare JSON string dies named instead of resolving an empty registry", async () => {
  await withStub('"hello"', GOOD_CALL, async (env) => {
    await assert.rejects(() => listReachChannels(env), /agent-reach channels returned an invalid response/);
    const refused = await runReach({ channel: "web", action: "search", query: "q" }, env);
    assert.equal(refused.ok, false);
    assert.equal(refused.error?.code, "UNAVAILABLE");
  });
});

test("reach-response: a channels field that is not an array and a null channel entry each die named", async () => {
  await withStub(JSON.stringify({ channels: { id: "web" } }), GOOD_CALL, async (env) => {
    await assert.rejects(() => listReachChannels(env), /agent-reach channels returned an invalid response/);
  });
  await withStub(JSON.stringify({ channels: [null] }), GOOD_CALL, async (env) => {
    await assert.rejects(() => listReachChannels(env), /agent-reach channels returned an invalid response/);
  });
});

test("reach-response: a garbled channels body keeps the standing unparseable message with no output bytes", async () => {
  await withStub("not json marker-789", GOOD_CALL, async (env) => {
    await assert.rejects(
      () => listReachChannels(env),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.equal(e.message, "agent-reach channels returned unparseable output");
        assert.ok(!e.message.includes("marker-789"));
        return true;
      },
    );
  });
});

test("reach-response: a call body of JSON null answers BAD_OUTPUT data instead of throwing out of runReach", async () => {
  await withStub(GOOD_CHANNELS, "null", async (env) => {
    const result = await runReach({ channel: "web", action: "search", query: "q" }, env);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "BAD_OUTPUT");
    assert.equal(result.error?.message, "agent-reach returned an invalid response");
  });
});

test("reach-response: an array call body, a non-array items field, a null item, and a non-object error field each answer BAD_OUTPUT", async () => {
  for (const callOut of ["[]", JSON.stringify({ ok: true, items: "nope" }), JSON.stringify({ ok: true, items: [null] }), JSON.stringify({ ok: false, error: "boom" })]) {
    await withStub(GOOD_CHANNELS, callOut, async (env) => {
      const result = await runReach({ channel: "web", action: "search", query: "q" }, env);
      assert.equal(result.ok, false);
      assert.equal(result.error?.code, "BAD_OUTPUT");
      assert.equal(result.error?.message, "agent-reach returned an invalid response");
    });
  }
});

test("reach-response: an unparseable call body answers BAD_OUTPUT with no slice of the CLI's stdout", async () => {
  await withStub(GOOD_CHANNELS, "GARBAGE marker-123 not json", async (env) => {
    const result = await runReach({ channel: "web", action: "search", query: "q" }, env);
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "BAD_OUTPUT");
    assert.equal(result.error?.message, "agent-reach returned unparseable output");
    assert.ok(!(result.error?.message ?? "").includes("marker-123"));
  });
});

test("reach-response: the legitimate shapes stay legitimate - both channels forms, items, a channel error as data, an ok body with no items", async () => {
  await withStub(GOOD_CHANNELS, GOOD_CALL, async (env) => {
    const channels = await listReachChannels(env);
    assert.deepEqual(channels.map((c) => c.id), ["web"]);
    const found = await runReach({ channel: "web", action: "search", query: "breaking news" }, env);
    assert.equal(found.ok, true);
    assert.equal(found.items?.[0].title, "Big story");
  });
  await withStub(JSON.stringify([{ id: "web", actions: ["search"] }]), JSON.stringify({ ok: true }), async (env) => {
    const channels = await listReachChannels(env);
    assert.deepEqual(channels.map((c) => c.id), ["web"]);
    const empty = await runReach({ channel: "web", action: "search", query: "q" }, env);
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.items, []);
  });
  await withStub(GOOD_CHANNELS, JSON.stringify({ ok: false, error: { code: "NEED_LOGIN", message: "login required", hint: "the user logs in themselves" } }), async (env) => {
    const denied = await runReach({ channel: "web", action: "search", query: "q" }, env);
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, "NEED_LOGIN");
    assert.match(denied.error?.hint ?? "", /logs in themselves/);
  });
});
