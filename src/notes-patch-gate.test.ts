import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, describeMemoryRecord, findMemoryRecordForNotePatch, notePatchBlocker, notePatchIdBlocker } from "./memory.js";
import { patchNote } from "./notes.js";

// The registry gate for the notes patch door
// (refusal-class sweep, 2026-12-02): `sam notes patch
// <id>` rode patchNote / validatePatchTarget with a raw
// id, and that seam's notePatchBlocker answers an
// unknown id with the bare "Cannot patch: record X no
// longer exists", so a phantom id and every folded form
// of a real record id (upper-case, or without its
// hyphens) died on that one line - the folded forms
// falsely claiming a live record is gone - naming no
// registry and offering no fold correction, at the door
// the owner uses to supersede one stored record by hand.
// notePatchIdBlocker in memory.ts is this door's name
// over the memory registry's ONE source (the shared
// memoryRegistryBlocker the memory archive and aliases
// doors already ride: an exact record id in ANY state
// reads no blocker, anything else refuses with the
// value echoed, the records named by id, scope, kind,
// and status only via describeMemoryRecord - a record's
// content never enters a refusal - plus a fold
// correction when exactly one record id matches folded
// for case and separators). The CLI door now resolves
// through findMemoryRecordForNotePatch and rides only
// the resolved canonical id into patchNote; an exact
// archived or out-of-scope id still meets patchNote's
// standing refusals past the gate, now provably about a
// real record. patchNote / notePatchBlocker keep their
// contracts for internal callers (the proposal gate and
// the executor name their record by construction).
// Writer-set grading: every record was created by
// MemoryStore.add with a randomUUID id and records are
// never deleted (archive is a status flip), so gating
// phantom ids out phantoms out no stored record; the
// unfiltered registry still shows every record.

function scratch(): { root: string; liveId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-notes-patch-gate-"));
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

test("notes patch gate: an exact id in any state reads no blocker and resolves", () => {
  const { root, liveId, archivedId } = scratch();
  try {
    assert.equal(notePatchIdBlocker(root, liveId), null);
    assert.equal(notePatchIdBlocker(root, archivedId), null);
    assert.equal(findMemoryRecordForNotePatch(root, liveId).id, liveId);
    assert.equal(findMemoryRecordForNotePatch(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes patch gate: an unknown id names the registry and never a record's content", () => {
  const { root } = scratch();
  try {
    const refusal = notePatchIdBlocker(root, "nosuchrecord");
    assert.equal(refusal, "Unknown memory record \"nosuchrecord\". Memory records: " + registry(root));
    assert.ok(!refusal!.includes("Secret original note alpha"));
    assert.ok(!refusal!.includes("Secret retired note beta"));
    assert.throws(() => findMemoryRecordForNotePatch(root, "nosuchrecord"), /Unknown memory record "nosuchrecord"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes patch gate: a folded real id refuses with the fold correction", () => {
  const { root, liveId } = scratch();
  try {
    const folded = liveId.replace(/-/g, "").toUpperCase();
    assert.equal(
      notePatchIdBlocker(root, folded),
      "Unknown memory record \"" + folded + "\". Memory records: " + registry(root) + ". Did you mean \"" + liveId + "\"?",
    );
    assert.throws(() => findMemoryRecordForNotePatch(root, folded), new RegExp("Did you mean \"" + liveId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes patch gate: an empty registry reads none recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-notes-patch-gate-empty-"));
  try {
    assert.equal(notePatchIdBlocker(root, "nosuchrecord"), "Unknown memory record \"nosuchrecord\". Memory records: none recorded");
    assert.throws(() => findMemoryRecordForNotePatch(root, "nosuchrecord"), /none recorded/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("notes patch gate: past the gate the standing seams keep their contracts", () => {
  const { root, liveId, archivedId } = scratch();
  try {
    // The resolved exact live id still patches through
    // the ONE gate, and the raw seams keep their
    // contracts for internal callers.
    const resolved = findMemoryRecordForNotePatch(root, liveId);
    const result = patchNote(root, { actor: "sam", id: resolved.id, content: "Replacement note text" });
    assert.equal(result.status, "pending_owner_approval");
    assert.equal(result.supersedes, liveId);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try {
      assert.equal(notePatchBlocker(store.get(archivedId), archivedId, "core"), "Cannot patch: record " + archivedId + " is already archived");
      assert.equal(notePatchBlocker(null, "nosuchrecord", "core"), "Cannot patch: record nosuchrecord no longer exists");
      assert.equal(store.listAll().length, 2);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
