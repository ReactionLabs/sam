import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./memory.js";
import { buildRecallBlock, recallEpisodesEnabled, searchRecallHits, semanticRecallHits } from "./recall.js";

function scratch(fn: (root: string, store: MemoryStore) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "sam-eps-"));
  const store = new MemoryStore(join(dir, ".sam", "missions.db"));
  try { fn(dir, store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

function plant(store: MemoryStore): void {
  store.add({ kind: "observation", content: "Dip's morning drink is a cortado with two shots of espresso.", source: "test", scope: "core" });
  store.add({ kind: "observation", content: "Episode: on November 27 Grok Bot was granted root access to the Nines box.", source: "episode:chat-sam", scope: "core" });
}

test("the opt-in config: env flag, profile list, and the off default", () => {
  assert.equal(recallEpisodesEnabled("sam", {}), false, "unset env reads off");
  assert.equal(recallEpisodesEnabled("sam", { SAM_RECALL_EPISODES: "1" }), true);
  assert.equal(recallEpisodesEnabled("sam", { SAM_RECALL_EPISODES: "true" }), true);
  assert.equal(recallEpisodesEnabled("dip", { SAM_RECALL_EPISODES: "0" }), false);
  assert.equal(recallEpisodesEnabled("dip", { SAM_RECALL_EPISODES: "false", SAM_RECALL_EPISODES_PROFILES: "dip" }), false, "an explicit off beats the profile list");
  assert.equal(recallEpisodesEnabled("dip", { SAM_RECALL_EPISODES_PROFILES: "sam, dip" }), true, "a named profile is on");
  assert.equal(recallEpisodesEnabled("sam", { SAM_RECALL_EPISODES_PROFILES: "dip" }), false, "an unnamed profile stays off");
});

test("episode records stay out of both topic paths by default and enter only with the opt-in", () => {
  scratch((root, store) => {
    plant(store);
    const query = "Grok Bot root access Nines box";
    const kwDefault = searchRecallHits(root, "sam", store, "Grok OR Bot OR root OR access", ["core"]);
    assert.ok(kwDefault.every(r => !r.source.startsWith("episode:")), "keyword path excludes episodes by default");
    const kwOptIn = searchRecallHits(root, "sam", store, "Grok OR Bot OR root OR access", ["core"], undefined, { includeEpisodes: true });
    assert.ok(kwOptIn.some(r => r.source.startsWith("episode:")), "keyword path admits the episode with the opt-in");
    const semDefault = semanticRecallHits(store, query, ["core"]);
    assert.ok(semDefault.every(r => !r.source.startsWith("episode:")), "semantic path excludes episodes by default");
    const semOptIn = semanticRecallHits(store, query, ["core"], 5, { includeEpisodes: true });
    assert.ok(semOptIn.some(r => r.source.startsWith("episode:")), "semantic path admits the episode with the opt-in");
  });
});

test("the default block is byte-identical with the opt-in explicitly off, and the opt-in surfaces the episode by topic", () => {
  scratch((root, store) => {
    plant(store);
    const message = "Grok Bot root access Nines box";
    const implicit = buildRecallBlock(root, { actor: "sam", message });
    const explicitOff = buildRecallBlock(root, { actor: "sam", message, includeEpisodes: false });
    assert.equal(implicit, explicitOff, "default and explicit-off assemble the identical block");
    const relevant = implicit.split("Records relevant to this message:")[1] ?? "";
    assert.ok(!relevant.includes("Grok Bot was granted"), "the episode does not ride the topic section by default");
    const optIn = buildRecallBlock(root, { actor: "sam", message, includeEpisodes: true });
    const optRelevant = optIn.split("Records relevant to this message:")[1] ?? "";
    assert.ok(optRelevant.includes("Grok Bot was granted"), "the episode rides the topic section with the opt-in");
  });
});
