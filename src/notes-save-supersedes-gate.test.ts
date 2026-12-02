import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, describeMemoryRecord, findMemoryRecordForNoteSaveSupersedes, notePatchBlocker, noteSaveSupersedesIdBlocker } from "./memory.js";
import { saveNote } from "./notes.js";

// The registry gate for the notes save --supersedes door
// (refusal-class sweep, 2026-12-02): `sam notes save
// --supersedes <id>` rode saveNote / validatePatchTarget
// with a raw id, and that seam's notePatchBlocker answers
// an unknown id with the bare "Cannot patch: record X no
// longer exists", so a phantom id and every folded form
// of a real record id (upper-case, or without its
// hyphens) died on that one line - the folded forms
// falsely claiming a live record is gone - naming no
// registry and offering no fold correction, at the door
// the owner uses to save a correcting note by hand.
// noteSaveSupersedesIdBlocker in memory.ts is this door's
// name over the memory registry's ONE source (the shared
// memoryRegistryBlocker the archive, aliases, and
// note-patch doors already ride: an exact record id in
// ANY state reads no blocker, anything else refuses with
// the value echoed, the records named by id, scope, kind,
// and status only via describeMemoryRecord - a record's
// content never enters a refusal - plus a fold correction
// when exactly one record id matches folded for case and
// separators). The CLI door now resolves through
// findMemoryRecordForNoteSaveSupersedes and rides only
// the resolved canonical id into saveNote; an exact
// archived or out-of-scope id still meets saveNote's
// standing validatePatchTarget refusals past the gate,
// now provably about a real record. saveNote /
// validatePatchTarget / notePatchBlocker keep their
// contracts for internal callers (the chat tool, the
// proposal gate, and the executor name their record by
// construction).
// Writer-set grading: every record was created by
// MemoryStore.add with a randomUUID id and records are
// never deleted (archive is a status flip), so gating
// phantom ids out phantoms out no stored record; the
// unfiltered registry still shows every record.

function scratch(): { root: string; liveId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-notes-save-supersedes-gate-"));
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

test("notes save supersedes gate: an exact id in any state reads no blocker and resolves", () => {
  const { root, liveId, archivedId } = scratch();
  try {
    assert.equal(noteSaveSupersedesIdBlocker(root, liveId), null);
    assert.equal(noteSaveSupersedesIdBlocker(root, archivedId), null);
    assert.equal(findMemoryRecordForNoteSaveSupersedes(root, liveId).id, liveId);
    assert.equal(findMemoryRecordForNoteSaveSupersedes(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes save supersedes gate: an unknown id names the registry and never a record's content", () => {
  const { root } = scratch();
  try {
    const refusal = noteSaveSupersedesIdBlocker(root, "nosuchrecord");
    assert.equal(refusal, "Unknown memory record \"nosuchrecord\". Memory records: " + registry(root));
    assert.ok(!refusal!.includes("Secret original note alpha"));
    assert.ok(!refusal!.includes("Secret retired note beta"));
    assert.throws(() => findMemoryRecordForNoteSaveSupersedes(root, "nosuchrecord"), /Unknown memory record "nosuchrecord"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes save supersedes gate: a folded real id refuses with the fold correction", () => {
  const { root, liveId } = scratch();
  try {
    const folded = liveId.replace(/-/g, "").toUpperCase();
    assert.equal(
      noteSaveSupersedesIdBlocker(root, folded),
      "Unknown memory record \"" + folded + "\". Memory records: " + registry(root) + ". Did you mean \"" + liveId + "\"?",
    );
    assert.throws(() => findMemoryRecordForNoteSaveSupersedes(root, folded), new RegExp("Did you mean \"" + liveId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes save supersedes gate: an empty registry reads none recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-notes-save-supersedes-gate-empty-"));
  try {
    assert.equal(noteSaveSupersedesIdBlocker(root, "nosuchrecord"), "Unknown memory record \"nosuchrecord\". Memory records: none recorded");
    assert.throws(() => findMemoryRecordForNoteSaveSupersedes(root, "nosuchrecord"), /none recorded/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes save supersedes gate: past the gate the standing seams keep their contracts", () => {
  const { root, liveId, archivedId } = scratch();
  try {
    // The resolved exact live id still saves through the
    // ONE gate as a hard note, an exact archived id still
    // meets saveNote's standing validatePatchTarget
    // refusal past the gate, and the raw seams keep their
    // contracts for internal callers.
    const resolved = findMemoryRecordForNoteSaveSupersedes(root, liveId);
    const result = saveNote(root, { actor: "sam", content: "Corrected note text", supersedes: resolved.id });
    assert.equal(result.status, "pending_owner_approval");
    assert.throws(
      () => saveNote(root, { actor: "sam", content: "Corrected note text", supersedes: archivedId }),
      new RegExp("Cannot patch: record " + archivedId + " is already archived"),
    );
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try {
      assert.equal(notePatchBlocker(store.get(archivedId), archivedId, "core"), "Cannot patch: record " + archivedId + " is already archived");
      assert.equal(notePatchBlocker(null, "nosuchrecord", "core"), "Cannot patch: record nosuchrecord no longer exists");
      assert.equal(store.listAll().length, 2);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
