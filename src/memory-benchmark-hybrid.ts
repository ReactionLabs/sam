/**
 * Memory benchmark, hybrid path (Memory V2, Lane H).
 *
 * The sibling harness (memory-benchmark.ts) measures the
 * lexical path. This one measures the HYBRID path -
 * keyword + lexical-semantic + vector, fused by RRF with
 * the freshness pass - against the same corpus, the same
 * queries, and the same bar, with a real embedding
 * provider from the environment (SAM_MEMORY_EMBEDDINGS
 * plus the provider key env; see embeddings.ts). It is a
 * separate file because the path is async and network-
 * backed: the lexical harness stays deterministic and
 * offline.
 *
 * What it prints:
 *   - a threshold sweep: corpus and query vectors are
 *     embedded ONCE, then every candidate similarity
 *     floor is scored locally, so the floor that ships
 *     (VECTOR_RECALL_THRESHOLD) is chosen from data -
 *     negatives must stay clean at any floor worth
 *     shipping;
 *   - the headline run at the shipped floor, through
 *     the production hybridRecallHits itself;
 *   - latency split honestly: local merge time vs the
 *     hybrid wall time (whose difference at a warm index
 *     is the query embedding's network time);
 *   - the supersession scenarios and the session
 *     category (default and episodes-opt-in) through the
 *     hybrid path.
 *
 * Rate limits are a provider fact, not a harness failure:
 * embed calls retry a rate-limit refusal with patient
 * backoff (the indexer is idempotent, so a retry resumes
 * where the last call stopped). If the provider still
 * refuses after the backoff budget, the run reports
 * BLOCKED with the provider's own status and exits 3 -
 * it never fabricates numbers.
 *
 * Run on a machine with the provider key in env:
 *   SAM_MEMORY_EMBEDDINGS=minimax MINIMAX_API_KEY=... \
 *     node dist/memory-benchmark-hybrid.js
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { MemoryStore, type MemoryRecord } from "./memory.js";
import { freshnessRank, mergeRecallHits, recallTerms, searchRecallHits, semanticRecallHits } from "./recall.js";
import {
  EmbeddingError, VECTOR_RECALL_THRESHOLD, embeddingProviderFromEnv, ensureVectorIndex,
  hybridRecallHits, reciprocalRankFusion, vectorRecallHits,
  type EmbeddingProvider,
} from "./embeddings.js";
import {
  BENCH_SCOPES, FACTS, QUERIES, SESSION_QUERIES, SUPERSESSION_FILLERS, SUPERSESSION_SCENARIOS,
  mergedHits, type Query,
} from "./memory-benchmark.js";

const SCOPES = BENCH_SCOPES;

function withRateLimitRetry(provider: EmbeddingProvider, delaysMs = [15_000, 30_000, 60_000, 90_000]): EmbeddingProvider {
  return {
    id: provider.id, model: provider.model,
    async embed(texts, kind) {
      let attempt = 0;
      for (;;) {
        try { return await provider.embed(texts, kind); }
        catch (error) {
          if (error instanceof EmbeddingError && error.rateLimited && attempt < delaysMs.length) {
            const wait = delaysMs[attempt];
            attempt += 1;
            console.log("  (rate limited by provider; waiting " + (wait / 1000) + "s, retry " + attempt + "/" + delaysMs.length + ")");
            await new Promise(r => setTimeout(r, wait));
            continue;
          }
          throw error;
        }
      }
    },
  };
}

function pct(n: number, d: number): string { return d === 0 ? "n/a" : (100 * n / d).toFixed(1) + "%"; }

interface Scored { hit1: boolean; hit5: boolean; falsePositives: number }

function score(merged: MemoryRecord[], query: Query, keyOf: Map<string, string>): Scored {
  const keys = merged.map(r => keyOf.get(r.id) ?? "");
  const at = (n: number): boolean => keys.slice(0, n).some(k => query.targets.includes(k));
  return {
    hit1: query.targets.length > 0 && at(1),
    hit5: query.targets.length > 0 && at(5),
    falsePositives: query.targets.length === 0 ? merged.length : 0,
  };
}

function summarize(rows: Array<{ query: Query; s: Scored }>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const cat of ["exact", "paraphrase", "folded", "negative"] as const) {
    const inCat = rows.filter(r => r.query.category === cat);
    if (cat === "negative") {
      out[cat] = { n: inCat.length, precisionEmpty: inCat.filter(r => r.s.falsePositives === 0).length / inCat.length, falsePositives: inCat.reduce((a, r) => a + r.s.falsePositives, 0) };
    } else {
      out[cat] = { n: inCat.length, recall1: inCat.filter(r => r.s.hit1).length / inCat.length, recall5: inCat.filter(r => r.s.hit5).length / inCat.length };
    }
  }
  const positives = rows.filter(r => r.query.targets.length > 0);
  out["overall"] = { positives: positives.length, recall1: positives.filter(r => r.s.hit1).length / positives.length, recall5: positives.filter(r => r.s.hit5).length / positives.length };
  return out;
}

function printSummary(label: string, summary: Record<string, unknown>): void {
  console.log(label);
  for (const cat of ["exact", "paraphrase", "folded", "negative"] as const) {
    const c = summary[cat] as { n: number; recall1?: number; recall5?: number; precisionEmpty?: number; falsePositives?: number };
    if (cat === "negative") console.log("  negative   n=" + c.n + "  precision (empty top 5) " + pct((c.precisionEmpty ?? 0) * c.n, c.n) + "  false-positive records shown: " + (c.falsePositives ?? 0));
    else console.log("  " + cat.padEnd(10) + " n=" + c.n + "  recall@1 " + pct((c.recall1 ?? 0) * c.n, c.n) + "  recall@5 " + pct((c.recall5 ?? 0) * c.n, c.n));
  }
  const o = summary["overall"] as { positives: number; recall1: number; recall5: number };
  console.log("  OVERALL positive n=" + o.positives + "  recall@1 " + pct(o.recall1 * o.positives, o.positives) + "  recall@5 " + pct(o.recall5 * o.positives, o.positives));
}

async function main(): Promise<void> {
  const raw = embeddingProviderFromEnv(process.env);
  if (!raw) {
    console.log("BLOCKED: no embedding provider configured. Set SAM_MEMORY_EMBEDDINGS=minimax and the provider key env (SAM_MODEL_API_KEY or MINIMAX_API_KEY).");
    process.exitCode = 2;
    return;
  }
  const provider = withRateLimitRetry(raw);
  console.log("SAM MEMORY BENCHMARK - hybrid path (provider " + provider.id + ", model " + provider.model + ", shipped floor " + VECTOR_RECALL_THRESHOLD + ")");
  const root = mkdtempSync(join(tmpdir(), "sam-membench-hybrid-"));
  try {
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    const keyOf = new Map<string, string>();
    try {
      for (const fact of FACTS) {
        const rec = store.add({ kind: fact.kind, content: fact.content, source: fact.source ?? "bench", scope: "core", aliases: fact.aliases });
        keyOf.set(rec.id, fact.key);
      }
      // Index the corpus (batched, idempotent).
      const indexStart = performance.now();
      let indexed = 0;
      try {
        indexed = await ensureVectorIndex(store, provider, SCOPES);
      } catch (error) {
        if (error instanceof EmbeddingError) {
          console.log("BLOCKED: corpus indexing failed after backoff: " + error.detail);
          process.exitCode = 3;
          return;
        }
        throw error;
      }
      console.log("Indexed " + indexed + " records in " + (performance.now() - indexStart).toFixed(0) + "ms (network, batched).");

      // Embed every query once for the sweep.
      const allQueries = [...QUERIES, ...SESSION_QUERIES];
      const queryVectors = new Map<string, number[]>();
      try {
        for (let i = 0; i < allQueries.length; i += 16) {
          const batch = allQueries.slice(i, i + 16);
          const vectors = await provider.embed(batch.map(q => q.q), "query");
          batch.forEach((q, j) => queryVectors.set(q.q, vectors[j]));
        }
      } catch (error) {
        if (error instanceof EmbeddingError) {
          console.log("BLOCKED: query embedding failed after backoff: " + error.detail);
          process.exitCode = 3;
          return;
        }
        throw error;
      }

      // Threshold sweep: local scoring from cached vectors.
      console.log("");
      console.log("Threshold sweep (local, from cached vectors):");
      const sweep: Record<string, unknown> = {};
      for (const threshold of [0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70]) {
        const rows = QUERIES.map(query => {
          const terms = recallTerms(query.q);
          const keyword = terms.length ? searchRecallHits(root, "sam", store, terms.join(" OR "), SCOPES) : [];
          const semantic = semanticRecallHits(store, query.q, SCOPES);
          const vector = vectorRecallHits(store, provider, queryVectors.get(query.q) ?? [], SCOPES, { threshold });
          const poolIds = [...keyword, ...semantic, ...vector].map(r => r.id);
          const sequences = poolIds.length > 1 ? store.sequences(poolIds) : new Map<string, number>();
          const merged = !vector.length
            ? mergeRecallHits(keyword, semantic, sequences)
            : freshnessRank(reciprocalRankFusion([keyword, semantic, vector], sequences), sequences).slice(0, 5);
          return { query, s: score(merged, query, keyOf) };
        });
        const summary = summarize(rows);
        sweep[String(threshold)] = summary;
        const neg = summary["negative"] as { falsePositives: number };
        const par = summary["paraphrase"] as { recall1: number; recall5: number };
        const over = summary["overall"] as { recall5: number };
        console.log("  floor " + threshold.toFixed(2) + ": paraphrase @1 " + pct(par.recall1 * 12, 12) + " @5 " + pct(par.recall5 * 12, 12) + " | overall @5 " + pct(over.recall5 * 34, 34) + " | negative FP records " + neg.falsePositives);
      }

      // Headline run at the shipped floor, through the
      // production hybridRecallHits (one query embedding
      // call per query, as a live turn pays).
      console.log("");
      const headlineRows: Array<{ query: Query; s: Scored }> = [];
      const hybridMs: number[] = [];
      const localMs: number[] = [];
      for (const query of QUERIES) {
        const l0 = performance.now();
        mergedHits(store, root, query.q);
        localMs.push(performance.now() - l0);
        const h0 = performance.now();
        const merged = await hybridRecallHits(root, "sam", store, query.q, SCOPES, provider);
        hybridMs.push(performance.now() - h0);
        headlineRows.push({ query, s: score(merged, query, keyOf) });
      }
      const headline = summarize(headlineRows);
      printSummary("Hybrid headline (shipped floor, production hybridRecallHits):", headline);
      const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
      const p95 = (xs: number[]): number => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length * 0.95)] ?? 0;
      console.log("Latency: local lexical merge mean " + mean(localMs).toFixed(2) + "ms p95 " + p95(localMs).toFixed(2) + "ms | hybrid wall (incl. query embedding network) mean " + mean(hybridMs).toFixed(2) + "ms p95 " + p95(hybridMs).toFixed(2) + "ms");

      // Session category through the hybrid path, default
      // and with the episodes opt-in on.
      const sessionDefault = SESSION_QUERIES.map(query => ({ query, s: score([], query, keyOf) }));
      for (const row of sessionDefault) {
        const merged = await hybridRecallHits(root, "sam", store, row.query.q, SCOPES, provider);
        row.s = score(merged, row.query, keyOf);
      }
      const sdHit5 = sessionDefault.filter(r => r.s.hit5).length;
      console.log("session (hybrid, default)    n=" + SESSION_QUERIES.length + "  topic recall@5 " + pct(sdHit5, SESSION_QUERIES.length));
      const sessionOptIn: Array<{ query: Query; s: Scored }> = [];
      for (const query of SESSION_QUERIES) {
        const merged = await hybridRecallHits(root, "sam", store, query.q, SCOPES, provider, { includeEpisodes: true });
        sessionOptIn.push({ query, s: score(merged, query, keyOf) });
      }
      const soHit5 = sessionOptIn.filter(r => r.s.hit5).length;
      console.log("session (hybrid, opt-in on)   n=" + SESSION_QUERIES.length + "  topic recall@5 " + pct(soHit5, SESSION_QUERIES.length));

      // Supersession through the hybrid path.
      console.log("");
      console.log("Supersession scenarios (hybrid):");
      let supPassed = 0;
      const supDetail: Record<string, boolean> = {};
      for (const scenario of SUPERSESSION_SCENARIOS) {
        const sRoot = mkdtempSync(join(tmpdir(), "sam-membench-hybrid-sup-"));
        try {
          const sStore = new MemoryStore(join(sRoot, ".sam", "missions.db"));
          try {
            for (const filler of SUPERSESSION_FILLERS) sStore.add({ kind: filler.kind, content: filler.content, source: "bench", scope: "core" });
            const oldRec = sStore.add({ kind: "observation", content: scenario.oldFact, source: "bench", scope: "core" });
            if (scenario.mode === "patched") sStore.archive(oldRec.id);
            const newRec = sStore.add({ kind: "observation", content: scenario.newFact, source: "bench", scope: "core" });
            await ensureVectorIndex(sStore, provider, SCOPES);
            const merged = await hybridRecallHits(sRoot, "sam", sStore, scenario.query, SCOPES, provider);
            const ids = merged.map(r => r.id);
            const newPos = ids.indexOf(newRec.id);
            const oldPos = ids.indexOf(oldRec.id);
            const passed = scenario.mode === "patched"
              ? (newPos >= 0 && oldPos === -1)
              : (newPos >= 0 && (oldPos === -1 || newPos < oldPos));
            if (passed) supPassed += 1;
            supDetail[scenario.name] = passed;
            console.log("  " + (passed ? "PASS" : "FAIL") + "  [" + scenario.mode + "] " + scenario.name + ": new at " + (newPos === -1 ? "absent" : "#" + (newPos + 1)) + ", old at " + (oldPos === -1 ? "absent" : "#" + (oldPos + 1)));
          } finally { sStore.close(); }
        } finally { rmSync(sRoot, { recursive: true, force: true }); }
      }
      console.log("supersession accuracy (hybrid): " + pct(supPassed, SUPERSESSION_SCENARIOS.length) + " (" + supPassed + "/" + SUPERSESSION_SCENARIOS.length + ")");

      console.log("");
      console.log("JSON " + JSON.stringify({
        provider: provider.id, model: provider.model, shippedThreshold: VECTOR_RECALL_THRESHOLD,
        indexed, sweep, headline,
        sessionHybridDefault: { n: SESSION_QUERIES.length, topicRecall5: sdHit5 / SESSION_QUERIES.length },
        sessionHybridOptIn: { n: SESSION_QUERIES.length, topicRecall5: soHit5 / SESSION_QUERIES.length },
        supersessionHybrid: { n: SUPERSESSION_SCENARIOS.length, passed: supPassed, detail: supDetail },
        latencyMs: { localMean: mean(localMs), localP95: p95(localMs), hybridMean: mean(hybridMs), hybridP95: p95(hybridMs) },
      }));
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

main().catch(error => {
  console.log("HYBRID BENCHMARK FAILED: " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
