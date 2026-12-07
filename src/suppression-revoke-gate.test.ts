import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CaptureGuardStore, findSuppression, suppressionRevokeBlocker, type CaptureSuppression } from "./capture-guard.js";

// The suppression gate for the memory unsuppress door:
// suppressions are listed by id, but `sam memory
// unsuppress <id>` rode CaptureGuardStore.revoke alone,
// so an unknown id - or a real id typed folded
// (upper-case, or without its hyphens) - silently
// returned {revoked:false}, naming nothing, at the door
// that lifts a standing do-not-store instruction: an
// unsuppress the owner believes landed leaves the
// suppression in force, and one that never existed reads
// exactly the same; an already-revoked id read the same
// false again. The id IS the key, so the registry the
// blocker names is the suppressions themselves, each
// described ONLY by id, profile, source, and status - a
// suppression's needle is the owner's secret words and
// never enters a refusal. The CLI unsuppress door now
// resolves through findSuppression (throwing
// suppressionRevokeBlocker, the ONE source over the
// capture suppressions registry alone for this door,
// before anything is revoked) and revokes by the
// resolved id; CaptureGuardStore.revoke keeps its
// boolean contract (false on a miss) for internal
// callers - the store seam stays permissive by design.

function fresh(): { root: string; first: CaptureSuppression; second: CaptureSuppression } {
  const root = mkdtempSync(join(tmpdir(), "sam-suppression-revoke-gate-"));
  const store = new CaptureGuardStore(root);
  try {
    const first = store.add("sam", "plum marmalade recipe", "test").record;
    const second = store.add("trading", "velvet ledger codeword", "test").record;
    return { root, first, second };
  } finally { store.close(); }
}

function registry(root: string): string {
  const store = new CaptureGuardStore(root);
  try {
    return store.list(undefined, true).map(s => s.id + " (profile " + s.profile + ", source " + s.source + ", status " + s.status + ")").join(", ");
  } finally { store.close(); }
}

function statusOf(root: string, id: string): string | undefined {
  const store = new CaptureGuardStore(root);
  try { return store.list(undefined, true).find(s => s.id === id)?.status; } finally { store.close(); }
}

test("suppression revoke gate: an exact active id reads no blocker and revokes by the resolved id", () => {
  const { root, first } = fresh();
  try {
    assert.equal(suppressionRevokeBlocker(root, first.id), null);
    const resolved = findSuppression(root, first.id);
    assert.equal(resolved.id, first.id);
    const store = new CaptureGuardStore(root);
    try { assert.equal(store.revoke(resolved.id), true); } finally { store.close(); }
    assert.equal(statusOf(root, first.id), "revoked");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppression revoke gate: a folded id is refused with the correction, revokes nothing, and names no needle", () => {
  const { root, first } = fresh();
  try {
    const folded = first.id.toUpperCase();
    const blocker = suppressionRevokeBlocker(root, folded)!;
    assert.equal(
      blocker,
      "Capture suppression not found: \"" + folded + "\". Capture suppressions: " + registry(root)
        + ". Did you mean \"" + first.id + "\"?",
    );
    assert.doesNotMatch(blocker, /plum marmalade|velvet ledger/);
    assert.throws(() => findSuppression(root, folded), (e: unknown) => e instanceof Error && e.message === blocker);
    assert.equal(statusOf(root, first.id), "active");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppression revoke gate: a hyphen-less folded id corrects the same way", () => {
  const { root, second } = fresh();
  try {
    const folded = second.id.replace(/-/g, "");
    const blocker = suppressionRevokeBlocker(root, folded)!;
    assert.match(blocker, new RegExp("\\. Did you mean \"" + second.id + "\"\\?$"));
    assert.equal(statusOf(root, second.id), "active");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppression revoke gate: an unknown id names the registry with no correction and no needle", () => {
  const { root } = fresh();
  try {
    const ghost = "123e4567-e89b-12d3-a456-426614174000";
    const blocker = suppressionRevokeBlocker(root, ghost)!;
    assert.equal(blocker, "Capture suppression not found: \"" + ghost + "\". Capture suppressions: " + registry(root));
    assert.doesNotMatch(blocker, /plum marmalade|velvet ledger/);
    assert.throws(() => findSuppression(root, ghost));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppression revoke gate: an empty registry names none recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-suppression-revoke-gate-"));
  try {
    assert.equal(
      suppressionRevokeBlocker(root, "123e4567-e89b-12d3-a456-426614174000"),
      "Capture suppression not found: \"123e4567-e89b-12d3-a456-426614174000\". Capture suppressions: none recorded",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppression revoke gate: an already-revoked id refuses naming that state, distinct from a miss", () => {
  const { root, first } = fresh();
  try {
    const store = new CaptureGuardStore(root);
    try { assert.equal(store.revoke(first.id), true); } finally { store.close(); }
    const blocker = suppressionRevokeBlocker(root, first.id)!;
    assert.equal(blocker, "Capture suppression \"" + first.id + "\" is already revoked. Capture suppressions: " + registry(root));
    assert.doesNotMatch(blocker, /plum marmalade|velvet ledger/);
    assert.throws(() => findSuppression(root, first.id), (e: unknown) => e instanceof Error && e.message === blocker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("suppression revoke gate: the store seam keeps its boolean contract", () => {
  const { root, first } = fresh();
  try {
    const store = new CaptureGuardStore(root);
    try {
      assert.equal(store.revoke("nope"), false);
      assert.equal(store.revoke(first.id), true);
      assert.equal(store.revoke(first.id), false);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
