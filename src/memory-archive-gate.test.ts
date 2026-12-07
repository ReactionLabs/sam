import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, describeMemoryRecord, findMemoryRecordToArchive, memoryArchiveBlocker } from "./memory.js";

// The archive gate for the memory archive door: `sam
// memory archive <id>` rode MemoryStore.archive alone
// and carried no description, so an unknown id - or a
// real record id typed folded (upper-case, or without
// its hyphens) - silently returned {archived: false}
// with exit 0, naming nothing, at the door that retires
// a record from every recall surface: an archive the
// owner believes landed leaves the record live in every
// prompt, and an already-archived record read exactly
// the same false, so live, archived, and never-existed
// were indistinguishable. Memory records carry no human
// name: the id IS the key, so memoryArchiveBlocker in
// memory.ts is the ONE source over the memory registry
// alone for this door (an exact live record reads no
// blocker; an exact already-archived record refuses
// naming that state; anything else refuses with the
// value echoed, the records named as the registry - id,
// scope, kind, and status ONLY, via describeMemoryRecord;
// a record's content is the owner's words and never
// enters a refusal - and a fold correction when exactly
// one record id matches folded for case and separators).
// The CLI archive door now resolves through
// findMemoryRecordToArchive (throwing the blocker before
// anything is archived) and archives by the resolved id;
// MemoryStore.archive keeps its boolean contract for
// internal callers - the store seam stays permissive by
// design.

function scratch(): { root: string; liveId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-memory-archive-gate-"));
  const store = new MemoryStore(join(root, ".sam", "missions.db"));
  try {
    const live = store.add({ kind: "observation", content: "Dip prefers a cortado in the morning", source: "test" });
    const archived = store.add({ kind: "decision", content: "The Zorblax launch code stays in the house", source: "test" });
    store.archive(archived.id);
    return { root, liveId: live.id, archivedId: archived.id };
  } finally { store.close(); }
}

function registry(root: string): string {
  const store = new MemoryStore(join(root, ".sam", "missions.db"));
  try { return store.listAll().map(describeMemoryRecord).join(", "); } finally { store.close(); }
}

test("memory archive gate: an exact live id reads no blocker and archives by the resolved id", () => {
  const { root, liveId } = scratch();
  try {
    assert.equal(memoryArchiveBlocker(root, liveId), null);
    const resolved = findMemoryRecordToArchive(root, liveId);
    assert.equal(resolved.id, liveId);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try {
      assert.equal(store.archive(resolved.id), true);
      assert.ok(store.get(liveId)!.archived_at);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory archive gate: a folded id is refused with the correction and the record stays live", () => {
  const { root, liveId } = scratch();
  try {
    const folded = liveId.replace(/-/g, "").toUpperCase();
    const blocker = memoryArchiveBlocker(root, folded)!;
    assert.equal(
      blocker,
      "Unknown memory record \"" + folded + "\". Memory records: " + registry(root) + ". Did you mean \"" + liveId + "\"?",
    );
    assert.throws(() => findMemoryRecordToArchive(root, folded), (e: unknown) => e instanceof Error && e.message === blocker);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try { assert.equal(store.get(liveId)!.archived_at, null); } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory archive gate: an unknown id names the registry, no correction, and no record content", () => {
  const { root } = scratch();
  try {
    const blocker = memoryArchiveBlocker(root, "00000000-0000-0000-0000-000000000000")!;
    assert.equal(blocker, "Unknown memory record \"00000000-0000-0000-0000-000000000000\". Memory records: " + registry(root));
    assert.doesNotMatch(blocker, /cortado|Zorblax|launch code/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory archive gate: an already-archived record refuses naming that state, distinct from a miss", () => {
  const { root, archivedId } = scratch();
  try {
    const blocker = memoryArchiveBlocker(root, archivedId)!;
    assert.equal(blocker, "Memory record \"" + archivedId + "\" is already archived. Memory records: " + registry(root));
    assert.throws(() => findMemoryRecordToArchive(root, archivedId), (e: unknown) => e instanceof Error && e.message === blocker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory archive gate: a folded already-archived id corrects to the archived record, never archives the live one", () => {
  const { root, liveId, archivedId } = scratch();
  try {
    const folded = archivedId.toUpperCase();
    const blocker = memoryArchiveBlocker(root, folded)!;
    assert.match(blocker, new RegExp("Did you mean \"" + archivedId + "\"\\?$"));
    assert.throws(() => findMemoryRecordToArchive(root, folded));
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try { assert.equal(store.get(liveId)!.archived_at, null); } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory archive gate: on an install with no records every target refuses and the registry reads none recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-memory-archive-gate-empty-"));
  try {
    assert.equal(memoryArchiveBlocker(root, "anything"), "Unknown memory record \"anything\". Memory records: none recorded");
    assert.throws(() => findMemoryRecordToArchive(root, "anything"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory archive gate: MemoryStore.archive keeps its boolean contract for internal callers", () => {
  const { root, liveId, archivedId } = scratch();
  try {
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try {
      assert.equal(store.archive("00000000-0000-0000-0000-000000000000"), false);
      assert.equal(store.archive(archivedId), false);
      assert.equal(store.archive(liveId), true);
      assert.equal(store.archive(liveId), false);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
