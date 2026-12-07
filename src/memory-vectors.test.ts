import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./memory.js";

function scratch(fn: (store: MemoryStore) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "sam-memvec-"));
  const store = new MemoryStore(join(dir, ".sam", "missions.db"));
  try { fn(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("sequences follow insertion order even when created_at ties", () => {
  scratch(store => {
    const a = store.add({ kind: "observation", content: "First statement of the fact.", source: "test" });
    const b = store.add({ kind: "observation", content: "Second statement of the fact.", source: "test" });
    const c = store.add({ kind: "observation", content: "Third statement of the fact.", source: "test" });
    const seqs = store.sequences([a.id, b.id, c.id]);
    assert.ok((seqs.get(a.id) ?? 0) < (seqs.get(b.id) ?? 0), "earlier insert has the smaller sequence");
    assert.ok((seqs.get(b.id) ?? 0) < (seqs.get(c.id) ?? 0), "later insert has the larger sequence");
    assert.equal(store.sequences(["no-such-id"]).size, 0);
    assert.equal(store.sequences([]).size, 0);
  });
});

test("record vectors round-trip, re-index on model switch, and respect scope and archive", () => {
  scratch(store => {
    const a = store.add({ kind: "observation", content: "Core fact one.", source: "test", scope: "core" });
    const b = store.add({ kind: "observation", content: "Private fact two.", source: "test", scope: "profile:dip" });
    // Nothing embedded yet: both read as missing for any model.
    assert.deepEqual(store.listMissingVectors("m1", ["core"]).map(r => r.id), [a.id]);
    assert.deepEqual(store.listMissingVectors("m1", ["profile:dip"]).map(r => r.id), [b.id]);

    store.setRecordVector(a.id, "m1", [1, 0, 0.5]);
    const found = store.recordVectors("m1", ["core"]);
    assert.equal(found.length, 1);
    assert.equal(found[0].record.id, a.id);
    assert.deepEqual([...found[0].vector], [1, 0, 0.5]);
    // Scope fence: the core read never sees the profile record's vector.
    store.setRecordVector(b.id, "m1", [0, 1, 0]);
    assert.equal(store.recordVectors("m1", ["core"]).length, 1);
    assert.equal(store.recordVectors("m1", ["profile:dip"]).length, 1);

    // A different model reads the record as missing (re-index on switch).
    assert.deepEqual(store.listMissingVectors("m2", ["core"]).map(r => r.id), [a.id]);
    store.setRecordVector(a.id, "m2", [0, 0, 1]);
    assert.equal(store.recordVectors("m1", ["core"]).length, 0, "the m1 row was replaced by the m2 row");
    assert.deepEqual([...store.recordVectors("m2", ["core"])[0].vector], [0, 0, 1]);

    // Archived records drop out of the vector read and the missing list.
    store.archive(a.id);
    assert.equal(store.recordVectors("m2", ["core"]).length, 0);
    assert.equal(store.listMissingVectors("m2", ["core"]).length, 0);
  });
});

test("vector writes validate their shape without ledgering a store failure", () => {
  scratch(store => {
    const a = store.add({ kind: "observation", content: "A fact.", source: "test" });
    assert.throws(() => store.setRecordVector(a.id, "", [1]), /Embedding model is required/);
    assert.throws(() => store.setRecordVector(a.id, "m1", []), /Embedding vector is empty/);
  });
});
