import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, describeMemoryRecord, findMemoryRecordForAliases, memoryAliasesBlocker } from "./memory.js";

// The aliases gate for the memory aliases door: `sam memory
// aliases <id>` rode MemoryStore.get / setAliases with a raw
// id, so an unknown id - or a real record id typed folded
// (upper-case, or without its hyphens) - printed a bare null
// and exited 0 in both its read form and its write forms: a
// replace the owner believes landed silently changed
// nothing, at the door that maintains the Q1 topic aliases
// recall matches on. memoryAliasesBlocker in memory.ts is
// this door's name over the memory registry's ONE source
// (the archive door's registry logic, shared through the
// internal memoryRegistryBlocker, so the two memory doors
// can never drift): an exact record id in ANY state reads
// no blocker (the seam reaches archived records too, and
// that reach is unchanged); anything else refuses with the
// value echoed, the records named as the registry (id,
// scope, kind, and status ONLY, via describeMemoryRecord -
// a record's content is the owner's words and never enters
// a refusal), and a fold correction when exactly one record
// id matches folded for case and separators. The CLI door
// resolves through findMemoryRecordForAliases before
// anything is read or written and rides the resolved id;
// MemoryStore.setAliases / get keep their null contracts
// for internal callers.

function scratch(): { root: string; liveId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-memory-aliases-gate-"));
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

test("memory aliases gate: an exact live id reads no blocker and resolves", () => {
  const { root, liveId } = scratch();
  try {
    assert.equal(memoryAliasesBlocker(root, liveId), null);
    assert.equal(findMemoryRecordForAliases(root, liveId).id, liveId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory aliases gate: an exact archived id reads no blocker (the seam reaches it)", () => {
  const { root, archivedId } = scratch();
  try {
    assert.equal(memoryAliasesBlocker(root, archivedId), null);
    const resolved = findMemoryRecordForAliases(root, archivedId);
    assert.equal(resolved.id, archivedId);
    assert.ok(resolved.archived_at);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory aliases gate: a folded id is refused with the correction and nothing is written", () => {
  const { root, liveId } = scratch();
  try {
    const folded = liveId.replace(/-/g, "").toUpperCase();
    const blocker = memoryAliasesBlocker(root, folded)!;
    assert.equal(
      blocker,
      "Unknown memory record \"" + folded + "\". Memory records: " + registry(root) + ". Did you mean \"" + liveId + "\"?",
    );
    assert.throws(() => findMemoryRecordForAliases(root, folded), (e: unknown) => e instanceof Error && e.message === blocker);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try { assert.deepEqual(store.get(liveId)!.aliases, []); } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory aliases gate: an unknown id is refused naming the registry, with no content in the refusal", () => {
  const { root } = scratch();
  try {
    const blocker = memoryAliasesBlocker(root, "deadbeef-0000-0000-0000-000000000000")!;
    assert.equal(
      blocker,
      "Unknown memory record \"deadbeef-0000-0000-0000-000000000000\". Memory records: " + registry(root),
    );
    assert.ok(!blocker.includes("cortado"));
    assert.ok(!blocker.includes("Zorblax"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory aliases gate: an empty registry refuses naming none recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-memory-aliases-gate-"));
  try {
    assert.equal(
      memoryAliasesBlocker(root, "deadbeef-0000-0000-0000-000000000000"),
      "Unknown memory record \"deadbeef-0000-0000-0000-000000000000\". Memory records: none recorded",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory aliases gate: a non-string value is refused, not crashed on", () => {
  const { root } = scratch();
  try {
    const blocker = memoryAliasesBlocker(root, undefined)!;
    assert.ok(blocker.startsWith("Unknown memory record \"undefined\". Memory records: "));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("memory aliases gate: the resolved id rides setAliases exactly as the seam did", () => {
  const { root, liveId } = scratch();
  try {
    const resolved = findMemoryRecordForAliases(root, liveId);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try {
      const updated = store.setAliases(resolved.id, ["coffee order"]);
      assert.deepEqual(updated!.aliases, ["coffee order"]);
      assert.deepEqual(store.get(liveId)!.aliases, ["coffee order"]);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
