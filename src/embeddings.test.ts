import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./memory.js";
import { stemToken, semanticTokens } from "./recall.js";
import {
  EmbeddingError, MiniMaxEmbeddingProvider, buildRecallBlockWithEmbeddings, cosineSimilarity,
  embeddingProviderFromEnv, ensureVectorIndex, hybridRecallHits, reciprocalRankFusion,
  vectorRecallHits, type EmbeddingProvider,
} from "./embeddings.js";

/** A deterministic local embedder: bag of stemmed tokens
 *  hashed into 128 buckets. Cosine over it tracks token
 *  overlap, which is enough to prove the seam's plumbing
 *  (indexing, merging, floors, fallbacks) without a
 *  network or a key. It proves mechanics, not quality -
 *  quality is the measured box run's job. */
function fakeProvider(model = "fake-1"): EmbeddingProvider {
  return {
    id: "fake", model,
    async embed(texts: string[]): Promise<number[][]> {
      return texts.map(text => {
        const v = new Array<number>(128).fill(0);
        for (const raw of semanticTokens(text)) {
          let h = 0;
          const stem = stemToken(raw);
          for (let i = 0; i < stem.length; i++) h = (h * 31 + stem.charCodeAt(i)) >>> 0;
          v[h % 128] += 1;
        }
        return v;
      });
    },
  };
}

function scratch(fn: (root: string, store: MemoryStore) => void | Promise<void>): Promise<void> | void {
  const dir = mkdtempSync(join(tmpdir(), "sam-emb-"));
  const store = new MemoryStore(join(dir, ".sam", "missions.db"));
  const done = () => { store.close(); rmSync(dir, { recursive: true, force: true }); };
  try {
    const out = fn(dir, store);
    if (out instanceof Promise) return out.then(() => done(), (e: unknown) => { done(); throw e; });
    done();
  } catch (e) { done(); throw e; }
}

test("cosine similarity: identical, orthogonal, and mismatched dimensions", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0, "a dimension mismatch is no signal");
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);
});

test("the MiniMax provider parses its own vectors shape and the OpenAI shape", async () => {
  const minimax = new MiniMaxEmbeddingProvider({
    baseUrl: "https://example.invalid/v1", apiKey: "k",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { texts?: string[]; type?: string };
      assert.deepEqual(body.texts, ["one", "two"]);
      assert.equal(body.type, "db");
      return new Response(JSON.stringify({ vectors: [[1, 0], [0, 1]], base_resp: { status_code: 0, status_msg: "success" } }), { status: 200 });
    },
  });
  assert.deepEqual(await minimax.embed(["one", "two"], "document"), [[1, 0], [0, 1]]);

  const openaiShaped = new MiniMaxEmbeddingProvider({
    baseUrl: "https://example.invalid/v1", apiKey: "k",
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ embedding: [0.5, 0.5] }] }), { status: 200 }),
  });
  assert.deepEqual(await openaiShaped.embed(["one"], "query"), [[0.5, 0.5]]);
});

test("the MiniMax provider names a rate limit and refuses a silent empty", async () => {
  const limited = new MiniMaxEmbeddingProvider({
    baseUrl: "https://example.invalid/v1", apiKey: "k",
    fetchImpl: async () => new Response(JSON.stringify({ vectors: null, base_resp: { status_code: 1002, status_msg: "rate limit exceeded(RPM)" } }), { status: 200 }),
  });
  await assert.rejects(
    () => limited.embed(["one"], "query"),
    (e: unknown) => e instanceof EmbeddingError && e.rateLimited && /1002/.test(e.detail),
  );
  const ragged = new MiniMaxEmbeddingProvider({
    baseUrl: "https://example.invalid/v1", apiKey: "k",
    fetchImpl: async () => new Response(JSON.stringify({ vectors: [[1, 0], [1]], base_resp: { status_code: 0 } }), { status: 200 }),
  });
  await assert.rejects(() => ragged.embed(["a", "b"], "query"), /Embedding request failed/);
});

test("the env seam: no opt-in or no key reads null, a configured minimax reads a provider", () => {
  assert.equal(embeddingProviderFromEnv({}), null);
  assert.equal(embeddingProviderFromEnv({ SAM_MEMORY_EMBEDDINGS: "minimax" }), null, "no key, no provider");
  assert.equal(embeddingProviderFromEnv({ SAM_MEMORY_EMBEDDINGS: "other", MINIMAX_API_KEY: "k" }), null, "an unknown provider name is not invented");
  const p = embeddingProviderFromEnv({ SAM_MEMORY_EMBEDDINGS: "minimax", MINIMAX_API_KEY: "k" });
  assert.equal(p?.id, "minimax");
  assert.equal(p?.model, "embo-01");
});

test("ensureVectorIndex embeds only the missing, and a retry resumes", async () => {
  await scratch(async (_root, store) => {
    const provider = fakeProvider();
    store.add({ kind: "observation", content: "Dip's truck is a silver F-150.", source: "test", scope: "core" });
    store.add({ kind: "observation", content: "Cole is in third grade at Trinity.", source: "test", scope: "core" });
    assert.equal(await ensureVectorIndex(store, provider, ["core"]), 2);
    assert.equal(await ensureVectorIndex(store, provider, ["core"]), 0, "a warm index embeds nothing");
    store.add({ kind: "observation", content: "The Nines dashboard runs on port 8792.", source: "test", scope: "core" });
    assert.equal(await ensureVectorIndex(store, provider, ["core"]), 1, "only the new record embeds");
  });
});

test("vectorRecallHits honors the floor, the scope fence, and the episode exclusion", async () => {
  await scratch(async (_root, store) => {
    const provider = fakeProvider();
    store.add({ kind: "observation", content: "Dip's truck is a silver F-150 with a toolbox in the bed.", source: "test", scope: "core" });
    store.add({ kind: "observation", content: "The truck toolbox holds a silver wrench and a spare tire gauge.", source: "episode:chat-x", scope: "core" });
    store.add({ kind: "observation", content: "A private truck note for another profile.", source: "test", scope: "profile:other" });
    await ensureVectorIndex(store, provider, ["core", "profile:other"]);
    const [qv] = await provider.embed(["what truck does Dip drive"], "query");
    const hits = vectorRecallHits(store, provider, qv, ["core"], { threshold: 0.1 });
    assert.ok(hits.some(r => r.content.includes("silver F-150")), "the token-sharing record surfaces");
    assert.ok(hits.every(r => !r.source.startsWith("episode:")), "episodes excluded by default");
    assert.ok(hits.every(r => r.scope === "core"), "the scope fence holds");
    const withEpisodes = vectorRecallHits(store, provider, qv, ["core"], { threshold: 0.1, includeEpisodes: true });
    assert.ok(withEpisodes.some(r => r.source.startsWith("episode:")), "the opt-in admits the episode");
    const floored = vectorRecallHits(store, provider, qv, ["core"], { threshold: 0.999 });
    assert.equal(floored.length, 0, "a floor above every match reads as no hits");
  });
});

test("reciprocal rank fusion rewards agreement across lists", () => {
  const mk = (id: string) => ({
    id, mission_id: null, kind: "observation" as const, content: "fact " + id, source: "test",
    source_hash: "x", created_at: "2026-01-01T00:00:00.000Z", archived_at: null, scope: "core", aliases: [],
  });
  const fused = reciprocalRankFusion([[mk("a"), mk("b")], [mk("b"), mk("c")]], new Map());
  assert.equal(fused[0].id, "b", "the record two lists rank beats the record one list tops");
});

test("hybridRecallHits falls back to the lexical merge when the provider dies", async () => {
  await scratch(async (root, store) => {
    store.add({ kind: "observation", content: "Dip prefers a cortado, made with two shots.", source: "test", scope: "core", aliases: ["morning drink order"] });
    const dead: EmbeddingProvider = {
      id: "dead", model: "dead-1",
      async embed(): Promise<number[][]> { throw new EmbeddingError("Embedding request failed", "provider status 1002 (rate limit)", true); },
    };
    const hits = await hybridRecallHits(root, "sam", store, "what is my morning drink order?", ["core"], dead);
    assert.ok(hits.some(r => r.content.includes("cortado")), "the lexical path still answers with the provider down");
  });
});

test("buildRecallBlockWithEmbeddings assembles a block, and a dead provider yields the plain block", async () => {
  await scratch(async (root, store) => {
    store.add({ kind: "observation", content: "Dip prefers a cortado, made with two shots.", source: "test", scope: "core", aliases: ["morning drink order"] });
    const block = await buildRecallBlockWithEmbeddings(root, { actor: "sam", message: "what is my morning drink order?" }, fakeProvider());
    assert.ok(block.includes("cortado"), "the hybrid block carries the record");
    const dead: EmbeddingProvider = {
      id: "dead", model: "dead-1",
      async embed(): Promise<number[][]> { throw new EmbeddingError("Embedding request failed", "transport", false); },
    };
    const fallback = await buildRecallBlockWithEmbeddings(root, { actor: "sam", message: "what is my morning drink order?" }, dead);
    assert.ok(fallback.includes("cortado"), "the fallback block is the lexical block");
  });
});
