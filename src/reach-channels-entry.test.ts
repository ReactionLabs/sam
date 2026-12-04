import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listReachChannels, resetReachCache } from "./reach.js";

// The reach channels reader's entry fields (2026-12-03,
// hourly run 20:04 EST): the channels reader graded the
// parsed body and its entries as plain objects (09:04 run)
// but never the fields it keys on, so a numeric id silently
// fell back to the name or silently deleted the channel
// from the registry, a bare-string actions field silently
// read as a channel declaring no actions, and a numeric
// action entry or numeric action name was silently dropped
// from the declaration. Every present, non-null id / name
// must now be a string, actions an array, and every action
// entry a string or a plain object carrying a string name,
// else the standing named invalid-response error. The
// legitimate shapes are pinned unmoved below.
function withChannels<T>(channelsOut: string, fn: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "sam-reach-entry-"));
  const bin = join(root, "agent-reach-stub.js");
  writeFileSync(bin, `console.log(${JSON.stringify(channelsOut)});\n`);
  const env = { ...process.env, SAM_AGENT_REACH_BIN: bin };
  resetReachCache();
  return fn(env).finally(() => { rmSync(root, { recursive: true, force: true }); resetReachCache(); });
}

const NAMED = /agent-reach channels returned an invalid response/;

test("reach-channels-entry: a numeric id dies named, with or without a name beside it", async () => {
  await withChannels(JSON.stringify([{ id: 42, name: "web", actions: ["search"] }]), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
  await withChannels(JSON.stringify([{ id: 42, actions: ["search"] }]), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
});

test("reach-channels-entry: a numeric name dies named instead of being silently ignored", async () => {
  await withChannels(JSON.stringify([{ id: "web", name: 42, actions: ["search"] }]), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
});

test("reach-channels-entry: an actions field that is not an array dies named instead of reading as no actions", async () => {
  await withChannels(JSON.stringify([{ id: "web", actions: "search" }]), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
});

test("reach-channels-entry: a numeric action entry and an array action entry each die named", async () => {
  await withChannels(JSON.stringify([{ id: "web", actions: [42, "search"] }]), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
  await withChannels(JSON.stringify([{ id: "web", actions: [["search"]] }]), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
});

test("reach-channels-entry: an action object with a numeric name or no name dies named", async () => {
  await withChannels(JSON.stringify([{ id: "web", actions: [{ name: 42 }] }]), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
  await withChannels(JSON.stringify([{ id: "web", actions: [{ label: "search" }] }]), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
});

test("reach-channels-entry: a full good entry resolves exactly as before, string and object actions alike", async () => {
  await withChannels(JSON.stringify([{ id: "web", actions: ["search", { name: "read" }] }]), async (env) => {
    assert.deepEqual(await listReachChannels(env), [{ id: "web", actions: ["search", "read"] }]);
  });
});

test("reach-channels-entry: a name-only entry still resolves under its name, and a null id beside a real name is absent, not invalid", async () => {
  await withChannels(JSON.stringify([{ name: "web", actions: ["search"] }]), async (env) => {
    assert.deepEqual(await listReachChannels(env), [{ id: "web", actions: ["search"] }]);
  });
  await withChannels(JSON.stringify([{ id: null, name: "web", actions: ["search"] }]), async (env) => {
    assert.deepEqual(await listReachChannels(env), [{ id: "web", actions: ["search"] }]);
  });
});

test("reach-channels-entry: an entry with neither id nor name still skips, and absent actions still reads as none declared", async () => {
  await withChannels(JSON.stringify([{ actions: ["search"] }, { id: "web" }]), async (env) => {
    assert.deepEqual(await listReachChannels(env), [{ id: "web", actions: [] }]);
  });
});

test("reach-channels-entry: the object channels form grades its entries' fields the same way", async () => {
  await withChannels(JSON.stringify({ channels: [{ id: "web", actions: [42] }] }), async (env) => {
    await assert.rejects(() => listReachChannels(env), NAMED);
  });
  await withChannels(JSON.stringify({ channels: [{ id: "web", actions: ["search"] }] }), async (env) => {
    assert.deepEqual(await listReachChannels(env), [{ id: "web", actions: ["search"] }]);
  });
});
