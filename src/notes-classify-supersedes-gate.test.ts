import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, describeMemoryRecord, findMemoryRecordForNoteClassifySupersedes, noteClassifySupersedesIdBlocker } from "./memory.js";
import { classifyNote } from "./notes.js";

// The registry gate for the notes classify --supersedes
// door (refusal-class sweep, 2026-12-02): `sam notes
// classify <content> --supersedes <id>` rode classifyNote
// with a raw id, and that seam answers ANY non-empty
// supersedes value with the hard tier and the reason "it
// names a record it supersedes (<value>)", never
// consulting the registry, so a phantom id and every
// folded form of a real record id (upper-case, or without
// its hyphens) printed that verdict and exited 0 - the
// folded and phantom forms asserting a supersession of a
// record that does not exist under that name - naming no
// registry and offering no fold correction, at the door
// the owner uses to preview a note's tier before saving
// it. noteClassifySupersedesIdBlocker in memory.ts is
// this door's name over the memory registry's ONE source
// (the shared memoryRegistryBlocker the archive, aliases,
// note-patch, and note-save doors already ride: an exact
// record id in ANY state reads no blocker, anything else
// refuses with the value echoed, the records named by id,
// scope, kind, and status only via describeMemoryRecord -
// a record's content never enters a refusal - plus a fold
// correction when exactly one record id matches folded
// for case and separators). The CLI door now resolves
// through findMemoryRecordForNoteClassifySupersedes and
// rides only the resolved canonical id into classifyNote;
// an exact id in any state still classifies hard, now
// naming the canonical id. classifyNote keeps its
// contract for internal callers (saveNote rides it with
// a supersedes id it validates itself through
// validatePatchTarget).
// Writer-set grading: every record was created by
// MemoryStore.add with a randomUUID id and records are
// never deleted (archive is a status flip), so gating
// phantom ids out phantoms out no stored record; the
// unfiltered registry still shows every record.

function scratch(): { root: string; liveId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-notes-classify-supersedes-gate-"));
  const store = new MemoryStore(join(root, ".sam", "missions.db"));
  try {
    const live = store.add({ kind: "observation", content: "Secret original note alpha", source: "test" });
    const archived = store.add({ kind: "decision", content: "Secret retired note beta", source: "test" });
    store.archive(archived.id);
    return { root, liveId: live.id, archivedId: archived.id };
  } finally { store.close(); }
}

function registry(root: string): string {
  const store = new MemoryStore(join(root, ".sam", "missions.db"));
  try { return store.listAll().map(describeMemoryRecord).join(", "); } finally { store.close(); }
}

test("notes classify supersedes gate: an exact id in any state reads no blocker and resolves", () => {
  const { root, liveId, archivedId } = scratch();
  try {
    assert.equal(noteClassifySupersedesIdBlocker(root, liveId), null);
    assert.equal(noteClassifySupersedesIdBlocker(root, archivedId), null);
    assert.equal(findMemoryRecordForNoteClassifySupersedes(root, liveId).id, liveId);
    assert.equal(findMemoryRecordForNoteClassifySupersedes(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes classify supersedes gate: an unknown id names the registry and never a record's content", () => {
  const { root } = scratch();
  try {
    const refusal = noteClassifySupersedesIdBlocker(root, "nosuchrecord");
    assert.equal(refusal, "Unknown memory record \"nosuchrecord\". Memory records: " + registry(root));
    assert.ok(!refusal!.includes("Secret original note alpha"));
    assert.ok(!refusal!.includes("Secret retired note beta"));
    assert.throws(() => findMemoryRecordForNoteClassifySupersedes(root, "nosuchrecord"), /Unknown memory record "nosuchrecord"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes classify supersedes gate: a folded real id refuses with the fold correction", () => {
  const { root, liveId } = scratch();
  try {
    const folded = liveId.replace(/-/g, "").toUpperCase();
    assert.equal(
      noteClassifySupersedesIdBlocker(root, folded),
      "Unknown memory record \"" + folded + "\". Memory records: " + registry(root) + ". Did you mean \"" + liveId + "\"?",
    );
    assert.throws(() => findMemoryRecordForNoteClassifySupersedes(root, folded), new RegExp("Did you mean \"" + liveId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes classify supersedes gate: an empty registry reads none recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-notes-classify-supersedes-gate-empty-"));
  try {
    assert.equal(noteClassifySupersedesIdBlocker(root, "nosuchrecord"), "Unknown memory record \"nosuchrecord\". Memory records: none recorded");
    assert.throws(() => findMemoryRecordForNoteClassifySupersedes(root, "nosuchrecord"), /none recorded/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes classify supersedes gate: past the gate the classification names the canonical id and stays pure", () => {
  const { root, liveId } = scratch();
  try {
    // The resolved exact id classifies hard naming the
    // canonical id; no --supersedes still classifies on
    // content alone; the raw seam keeps its contract for
    // internal callers; and classifying writes nothing.
    const resolved = findMemoryRecordForNoteClassifySupersedes(root, liveId);
    assert.deepEqual(
      classifyNote("a plain helpful fact", { supersedes: resolved.id }),
      { tier: "hard", reason: "it names a record it supersedes (" + liveId + ")" },
    );
    assert.deepEqual(classifyNote("a plain helpful fact", { supersedes: null }), { tier: "soft", reason: null });
    assert.deepEqual(
      classifyNote("a plain helpful fact", { supersedes: "nosuchrecord" }),
      { tier: "hard", reason: "it names a record it supersedes (nosuchrecord)" },
    );
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try { assert.equal(store.listAll().length, 2); } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
