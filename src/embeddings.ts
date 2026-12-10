import { join, resolve } from "node:path";
import { MemoryStore, type MemoryRecord } from "./memory.js";
import { visibleScopes } from "./links.js";
import {
  buildRecallBlock, mergeRecallHits, recallTerms, searchRecallHits, semanticRecallHits,
  freshnessRank, type RecallHitOptions,
} from "./recall.js";

/**
 * Hybrid retrieval (Memory V2, Lane H): a pluggable
 * embedding seam beside the FTS/lexical path.
 *
 * The seam: an EmbeddingProvider turns texts into vectors.
 * MiniMax is the first provider because SAM runs MiniMax
 * (embo-01, POST {base}/embeddings with {model, texts,
 * type} - the provider's own request shape, verified
 * against the live API 2026-12-07; the OpenAI-style
 * {input} shape is refused there). The interface is
 * provider-shaped, not MiniMax-shaped: another provider
 * is a new class, and NO provider configured is a
 * first-class state - embeddingProviderFromEnv returns
 * null and every caller falls back to the lexical merge,
 * which is exactly the non-embedding path.
 *
 * Vectors live in the memory store's own database
 * (memory_vectors in missions.db, through MemoryStore -
 * the openDatabase single door is untouched, no new
 * engine). Indexing is lazy and idempotent:
 * ensureVectorIndex embeds only the live scoped records
 * that lack a vector for the provider's model, so a
 * steady-state turn pays one query embedding and a model
 * switch re-indexes.
 *
 * The hybrid merge is reciprocal-rank fusion over the
 * three ranked lists (keyword, lexical-semantic, vector),
 * then the same freshness pass the lexical merge runs,
 * capped at 5 - so a changed fact still answers with its
 * newest statement when the vector path is the one that
 * found it. The vector path has a similarity floor
 * (VECTOR_RECALL_THRESHOLD): below it a record is not a
 * hit at all, which is the guard that keeps absent facts
 * absent - the baseline's negative precision is 100%
 * with zero false positives, and a vector path that
 * loosened that would fail the bar outright.
 *
 * Failure discipline matches recall's own: an embedding
 * failure never breaks a turn and never degrades the
 * answer silently - the hybrid entry points fall back to
 * the lexical merge (the no-embedding behavior) and the
 * block builder falls back to buildRecallBlock whole.
 */

export type EmbeddingKind = "query" | "document";

export interface EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  embed(texts: string[], kind: EmbeddingKind): Promise<number[][]>;
}

/** An embedding call failed. `detail` names the class and
 *  the provider's own status in words - never a key, never
 *  a response body (bodies can carry account data). */
export class EmbeddingError extends Error {
  readonly detail: string;
  readonly rateLimited: boolean;
  constructor(message: string, detail: string, rateLimited = false) {
    super(message);
    this.name = "EmbeddingError";
    this.detail = detail;
    this.rateLimited = rateLimited;
  }
}

type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

/** MiniMax embeddings (embo-01). Request shape is the
 *  provider's own: {model, texts, type: "db"|"query"};
 *  the response carries {vectors, base_resp} and a call
 *  can return HTTP 200 with base_resp.status_code != 0
 *  (1002 = rate limit exceeded) and vectors null - that
 *  is an error here, never an empty result. The parser
 *  also accepts the OpenAI-shaped {data:[{embedding}]}
 *  payload so the same class can front an OpenAI-style
 *  embeddings endpoint behind the seam. */
export class MiniMaxEmbeddingProvider implements EmbeddingProvider {
  readonly id = "minimax";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchImpl;
  constructor(opts: { baseUrl: string; apiKey: string; model?: string; fetchImpl?: FetchImpl }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.model = opts.model?.trim() || "embo-01";
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  }
  async embed(texts: string[], kind: EmbeddingKind): Promise<number[][]> {
    if (!texts.length) return [];
    let res: Response;
    try {
      res = await this.fetchImpl(this.baseUrl + "/embeddings", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + this.apiKey },
        body: JSON.stringify({ model: this.model, texts, type: kind === "query" ? "query" : "db" }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      const code = (error as { cause?: { code?: unknown } })?.cause?.code;
      throw new EmbeddingError("Embedding request failed", "transport" + (typeof code === "string" && code ? " " + code : ""), false);
    }
    let parsed: unknown = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    if (!parsed || typeof parsed !== "object") {
      throw new EmbeddingError("Embedding request failed", "HTTP " + res.status + ", unparseable body", res.status === 429);
    }
    const body = parsed as { vectors?: unknown; data?: unknown; base_resp?: { status_code?: unknown; status_msg?: unknown } };
    const statusCode = typeof body.base_resp?.status_code === "number" ? body.base_resp.status_code : 0;
    if (statusCode !== 0) {
      const msg = typeof body.base_resp?.status_msg === "string" ? body.base_resp.status_msg : "provider error";
      throw new EmbeddingError("Embedding request failed", "provider status " + statusCode + " (" + msg.slice(0, 80) + ")", statusCode === 1002 || /rate limit/i.test(msg));
    }
    if (res.status !== 200) {
      throw new EmbeddingError("Embedding request failed", "HTTP " + res.status, res.status === 429);
    }
    let vectors: number[][] | null = null;
    if (Array.isArray(body.vectors) && body.vectors.every(v => Array.isArray(v))) {
      vectors = body.vectors as number[][];
    } else if (Array.isArray(body.data)) {
      const rows = body.data as Array<{ embedding?: unknown }>;
      if (rows.every(r => Array.isArray(r?.embedding))) vectors = rows.map(r => r.embedding as number[]);
    }
    if (!vectors || vectors.length !== texts.length) {
      throw new EmbeddingError("Embedding request failed", "response carried " + (vectors ? vectors.length : "no") + " vectors for " + texts.length + " texts", false);
    }
    const dims = vectors[0]?.length ?? 0;
    if (!dims || vectors.some(v => v.length !== dims || v.some(n => typeof n !== "number" || !Number.isFinite(n)))) {
      throw new EmbeddingError("Embedding request failed", "ragged or non-numeric vectors", false);
    }
    return vectors;
  }
}

/** The configured embedding provider, or null. The seam
 *  is opt-in by environment, in SAM's env-only config
 *  convention: SAM_MEMORY_EMBEDDINGS names the provider
 *  ("minimax"); anything else, or no key for it, reads
 *  null and retrieval is the lexical path untouched. The
 *  key rides the same env names the chat provider uses
 *  (SAM_MODEL_API_KEY, else MINIMAX_API_KEY); the value
 *  is read for the request header only, never persisted
 *  or printed. */
export function embeddingProviderFromEnv(env: NodeJS.ProcessEnv = process.env): EmbeddingProvider | null {
  const name = (env.SAM_MEMORY_EMBEDDINGS ?? "").trim().toLowerCase();
  if (!name) return null;
  if (name !== "minimax") return null;
  const key = (env.SAM_MODEL_API_KEY ?? "").trim() || (env.MINIMAX_API_KEY ?? "").trim();
  if (!key) return null;
  let base = (env.SAM_EMBEDDING_ENDPOINT ?? "").trim() || (env.MINIMAX_BASE_URL ?? "").trim();
  if (!base) {
    const endpoint = (env.SAM_MODEL_ENDPOINT ?? "").trim();
    base = endpoint ? endpoint.replace(/\/chat\/completions\/?$/, "") : "https://api.minimax.io/v1";
  }
  return new MiniMaxEmbeddingProvider({ baseUrl: base, apiKey: key, model: (env.SAM_EMBEDDING_MODEL ?? "").trim() || "embo-01" });
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  if (!n || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** The vector path's similarity floor. Below it a record
 *  is not a hit at all - this is the negative-precision
 *  guard, set from the Lane H threshold sweep on the
 *  benchmark corpus (see the results report): the floor
 *  sits above every negative query's best corpus match
 *  and below the paraphrase hits the path exists to add. */
export const VECTOR_RECALL_THRESHOLD = 0.5;

const EMBED_BATCH = 16;

/** Embed every live scoped record that lacks a vector
 *  for this provider's model (newest 500, the semantic
 *  path's own scan cap) and persist the vectors. Returns
 *  how many records were embedded. Idempotent: a retry
 *  after a partial failure resumes where the last one
 *  stopped, because embedded records no longer read as
 *  missing. Throws the provider's EmbeddingError - the
 *  caller decides whether that means fallback. */
export async function ensureVectorIndex(store: MemoryStore, provider: EmbeddingProvider, scopes: string[], limit = 500): Promise<number> {
  const missing = store.listMissingVectors(provider.model, scopes, limit);
  let done = 0;
  for (let i = 0; i < missing.length; i += EMBED_BATCH) {
    const batch = missing.slice(i, i + EMBED_BATCH);
    const vectors = await provider.embed(batch.map(r => r.content), "document");
    batch.forEach((record, j) => { store.setRecordVector(record.id, provider.model, vectors[j]); });
    done += batch.length;
  }
  return done;
}

/** Vector hits for one query vector: cosine over the
 *  scoped stored vectors, the similarity floor applied,
 *  best first. Episode records are excluded unless the
 *  same opt-in the lexical paths take is on. */
export function vectorRecallHits(store: Pick<MemoryStore, "recordVectors">, provider: Pick<EmbeddingProvider, "model">, queryVector: ArrayLike<number>, scopes: string[], opts?: RecallHitOptions & { limit?: number; threshold?: number }): MemoryRecord[] {
  const threshold = opts?.threshold ?? VECTOR_RECALL_THRESHOLD;
  const scored: Array<{ record: MemoryRecord; score: number }> = [];
  for (const { record, vector } of store.recordVectors(provider.model, scopes)) {
    if (!opts?.includeEpisodes && record.source.startsWith("episode:")) continue;
    const score = cosineSimilarity(queryVector, vector);
    if (score >= threshold) scored.push({ record, score });
  }
  scored.sort((a, b) => b.score - a.score || (b.record.created_at ?? "").localeCompare(a.record.created_at ?? ""));
  return scored.slice(0, opts?.limit ?? 5).map(s => s.record);
}

/** Reciprocal-rank fusion of ranked lists: a record's
 *  score is the sum over lists of 1/(60 + rank). The
 *  constant is the standard RRF dampener - top ranks
 *  dominate, and a record two paths agree on outranks a
 *  record one path loves. Ties break newest first, then
 *  by insertion sequence, so the fusion is deterministic. */
export function reciprocalRankFusion(lists: MemoryRecord[][], sequences: Map<string, number>): MemoryRecord[] {
  const scores = new Map<string, { record: MemoryRecord; score: number }>();
  for (const list of lists) {
    list.forEach((record, rank) => {
      const entry = scores.get(record.id) ?? { record, score: 0 };
      entry.score += 1 / (60 + rank + 1);
      scores.set(record.id, entry);
    });
  }
  return [...scores.values()]
    .sort((a, b) => (b.score - a.score)
      || (b.record.created_at ?? "").localeCompare(a.record.created_at ?? "")
      || (sequences.get(b.record.id) ?? 0) - (sequences.get(a.record.id) ?? 0))
    .map(e => e.record);
}

/** The hybrid message-relevant list: the lexical paths
 *  run exactly as the default path runs them; the vector
 *  path adds its hits; the three lists fuse by RRF and
 *  the freshness pass orders the result. Any embedding
 *  failure (no key, rate limit, transport) returns the
 *  lexical merge - the no-embedding behavior - rather
 *  than a lesser answer dressed as hybrid. */
export async function hybridRecallHits(root: string, actor: string, store: MemoryStore, message: string, scopes: string[], provider: EmbeddingProvider, opts?: RecallHitOptions): Promise<MemoryRecord[]> {
  const terms = recallTerms(message);
  if (!terms.length) return [];
  const keyword = searchRecallHits(root, actor, store, terms.join(" OR "), scopes, undefined, opts);
  const semantic = semanticRecallHits(store, message, scopes, 5, opts);
  const poolIds = [...keyword, ...semantic].map(r => r.id);
  let sequences = new Map<string, number>();
  try { sequences = store.sequences(poolIds); } catch { sequences = new Map(); }
  let vector: MemoryRecord[];
  try {
    await ensureVectorIndex(store, provider, scopes);
    const embedded = await provider.embed([message], "query");
    if (!embedded.length) return mergeRecallHits(keyword, semantic, sequences);
    vector = vectorRecallHits(store, provider, embedded[0], scopes, opts);
  } catch {
    return mergeRecallHits(keyword, semantic, sequences);
  }
  if (!vector.length) return mergeRecallHits(keyword, semantic, sequences);
  const vectorIds = vector.map(r => r.id);
  try { for (const [id, seq] of store.sequences(vectorIds)) sequences.set(id, seq); } catch { /* fusion keeps its own order */ }
  return freshnessRank(reciprocalRankFusion([keyword, semantic, vector], sequences), sequences).slice(0, 5);
}

/** buildRecallBlock with the hybrid path feeding its
 *  message-relevant section. Everything else (standing,
 *  episodes recency, fitting, failure discipline) is the
 *  shipped builder's own, reached through its messageHits
 *  seam. Any failure anywhere in the hybrid pre-pass
 *  falls back to the plain builder - recall never breaks
 *  a turn, and a dead embedding provider reads exactly
 *  as no embedding provider. */
export async function buildRecallBlockWithEmbeddings(root: string, opts: { actor: string; message: string; sessionStart?: boolean; includeEpisodes?: boolean }, provider: EmbeddingProvider): Promise<string> {
  try {
    const scopes = visibleScopes(root, opts.actor);
    if (!scopes.length) return buildRecallBlock(root, opts);
    const store = new MemoryStore(join(resolve(root), ".sam", "missions.db"));
    let hits: MemoryRecord[];
    try {
      hits = await hybridRecallHits(root, opts.actor, store, opts.message, scopes, provider, { includeEpisodes: opts.includeEpisodes });
    } finally { store.close(); }
    return buildRecallBlock(root, { ...opts, messageHits: hits });
  } catch {
    return buildRecallBlock(root, opts);
  }
}
