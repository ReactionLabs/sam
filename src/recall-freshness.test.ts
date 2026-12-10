import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, type MemoryRecord } from "./memory.js";
import { buildRecallBlock, contentStemSet, freshnessRank, mergeRecallHits, topicalOverlap } from "./recall.js";

function record(content: string, created_at: string, id: string): MemoryRecord {
  return {
    id, mission_id: null, kind: "observation", content, source: "test",
    source_hash: "x", created_at, archived_at: null, scope: "core", aliases: [],
  };
}

test("topical overlap groups restatements and separates distinct facts", () => {
  const oldPhone = contentStemSet(record("Second Shift's business phone number is 813-555-0100.", "2026-01-01T00:00:00.000Z", "a"));
  const newPhone = contentStemSet(record("Second Shift's business phone number is 813-368-8602, published in the marketing footer.", "2026-01-02T00:00:00.000Z", "b"));
  assert.ok(topicalOverlap(oldPhone, newPhone) >= 0.5, "a restated phone number groups with its predecessor");

  const pricing = contentStemSet(record("Second Shift's public pricing is $360 quarterly or $1,350 annual, with no monthly tier.", "2026-01-01T00:00:00.000Z", "c"));
  assert.ok(topicalOverlap(pricing, newPhone) < 0.5, "pricing and the phone number are different facts about one business");

  const cortado = contentStemSet(record("Dip's morning drink is a cortado with two shots of espresso from the corner cafe.", "2026-01-01T00:00:00.000Z", "d"));
  const flatWhite = contentStemSet(record("Dip tried a flat white last spring and did not care for it.", "2026-01-01T00:00:00.000Z", "e"));
  assert.ok(topicalOverlap(cortado, flatWhite) < 0.5, "the cortado and the flat white do not group");
});

test("freshnessRank puts the newer restatement first and never leapfrogs unrelated records", () => {
  const oldFact = record("The JAKS approval pack for Week 13 goes to John only.", "2026-01-02T00:00:00.000Z", "old");
  const unrelated = record("Dip prefers vinyl records over streaming for weekend listening.", "2026-01-03T00:00:00.000Z", "mid");
  const newFact = record("The JAKS approval pack for Week 13 goes to Allen and John.", "2026-01-02T00:00:00.000Z", "new");
  // Same created_at millisecond on purpose: the insertion
  // sequence is the tiebreak that orders the pair.
  const seqs = new Map([["old", 1], ["mid", 2], ["new", 3]]);
  const ranked = freshnessRank([oldFact, unrelated, newFact], seqs);
  assert.deepEqual(ranked.map(r => r.id), ["new", "old", "mid"], "newer statement first inside its group; the unrelated record keeps its place after the group");
});

test("freshnessRank is a no-op when nothing groups", () => {
  const a = record("Dip's truck is a silver F-150 with a toolbox in the bed.", "2026-01-01T00:00:00.000Z", "a");
  const b = record("Cole's Florida KidCare proofs are due March 28, 2027.", "2026-01-02T00:00:00.000Z", "b");
  const seqs = new Map([["a", 1], ["b", 2]]);
  assert.deepEqual(freshnessRank([a, b], seqs).map(r => r.id), ["a", "b"]);
  assert.deepEqual(freshnessRank([a], seqs).map(r => r.id), ["a"]);
});

test("mergeRecallHits keeps keyword order, appends semantic finds, caps at 5", () => {
  const mk = (id: string, content: string): MemoryRecord => record(content, "2026-01-01T00:00:00.000Z", id);
  const kw = [mk("k1", "alpha one"), mk("k2", "beta two"), mk("k3", "gamma three")];
  const sem = [mk("k2", "beta two"), mk("s1", "delta four"), mk("s2", "epsilon five"), mk("s3", "zeta six")];
  const merged = mergeRecallHits(kw, sem, new Map());
  assert.deepEqual(merged.map(r => r.id), ["k1", "k2", "k3", "s1", "s2"]);
});

test("an unpatched changed fact answers with the newer statement first in the shipped block", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-fresh-"));
  try {
    const store = new MemoryStore(join(dir, ".sam", "missions.db"));
    let oldId = "", newId = "";
    try {
      store.add({ kind: "observation", content: "Dip prefers vinyl records over streaming for weekend listening.", source: "test" });
      const old = store.add({ kind: "observation", content: "Second Shift's business phone number is 813-555-0100.", source: "test" });
      const newer = store.add({ kind: "observation", content: "Second Shift's business phone number is 813-368-8602, published in the marketing footer.", source: "test" });
      oldId = old.id; newId = newer.id;
    } finally { store.close(); }
    assert.ok(oldId && newId && oldId !== newId);
    const block = buildRecallBlock(dir, { actor: "sam", message: "Second Shift business phone number" });
    const newAt = block.indexOf("813-368-8602");
    const oldAt = block.indexOf("813-555-0100");
    assert.ok(newAt >= 0, "the newer phone number is in the block");
    assert.ok(oldAt === -1 || newAt < oldAt, "the newer phone number reads before the stale one");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
