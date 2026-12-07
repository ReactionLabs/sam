import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeApprovedTestRun, findRunRequestForExecute, listRunRequests, requestTestRun, runExecuteBlocker } from "./approved-test-runner.js";

// The run request gate for the run execute door:
// `sam run execute --id <uuid> --confirm <sha256>` rode
// executeApprovedTestRun with a raw id, so an unknown
// well-formed UUID died on a raw filesystem ENOENT
// leaking the workspace path (the lstat on
// .sam/run-<id>.json), and a real request id typed
// folded (upper-case) died on the bare "Invalid run ID"
// (validId is lower-case only), naming no registry and
// offering no fold correction, at the door the owner
// uses to spend a one-use run approval - the one door
// in the run family that executes. The door now
// resolves through runExecuteBlocker /
// findRunRequestForExecute (the ONE source over the
// pending run request registry for this door): an exact
// id reads no blocker (the gate is resolution only -
// executeApprovedTestRun's own digest, expiry, and
// request-safety checks stay the ONE source for whether
// a resolved request can execute); anything else
// refuses with the value echoed and the pending run
// requests named as the registry, each described ONLY
// by id and kind (a request's digest is the owner's
// one-use confirmation and never enters a refusal),
// plus a fold correction when exactly one request id
// matches folded for case and separators. A refused
// execute claims nothing and executes nothing.
// executeApprovedTestRun keeps its bare contracts for
// internal callers - the seam stays as it is by design.

const UNKNOWN = "deadbeef-0000-0000-0000-000000000000";

function fresh(): { root: string; id: string; digest: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-run-execute-gate-"));
  const request = requestTestRun(root, "build");
  return { root, id: request.id, digest: request.digest };
}

function fullRegistry(root: string): string {
  return listRunRequests(root)
    .map(r => r.id + " (kind \"" + r.kind + "\")")
    .join(", ");
}

test("run execute gate: an exact id reads no blocker and resolves", () => {
  const { root, id } = fresh();
  try {
    assert.equal(runExecuteBlocker(root, id), null);
    const found = findRunRequestForExecute(root, id);
    assert.equal(found.id, id);
    assert.equal(found.kind, "build");
    assert.equal(listRunRequests(root).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("run execute gate: an unknown id refuses naming the registry, described by id and kind only, and claims nothing", () => {
  const { root, id, digest } = fresh();
  try {
    const blocker = runExecuteBlocker(root, UNKNOWN);
    assert.equal(blocker, "Unknown run request \"" + UNKNOWN + "\". Run requests: " + fullRegistry(root));
    assert.throws(() => findRunRequestForExecute(root, UNKNOWN), new Error(blocker as string));
    assert.ok(!(blocker as string).includes(digest), "no digest enters a refusal");
    assert.ok(!(blocker as string).includes(root), "no workspace path enters a refusal");
    // A refused execute claims nothing: the request stays pending.
    assert.equal(listRunRequests(root).length, 1);
    assert.equal(listRunRequests(root)[0].id, id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("run execute gate: a folded id refuses with the fold correction and claims nothing", () => {
  const { root, id } = fresh();
  try {
    const folded = id.toUpperCase();
    const blocker = runExecuteBlocker(root, folded);
    assert.equal(blocker, "Unknown run request \"" + folded + "\". Run requests: " + fullRegistry(root) + ". Did you mean \"" + id + "\"?");
    assert.throws(() => findRunRequestForExecute(root, folded), new Error(blocker as string));
    const noHyphens = id.replace(/-/g, "");
    assert.ok((runExecuteBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + id + "\"?"));
    assert.equal(listRunRequests(root).length, 1);
    assert.equal(listRunRequests(root)[0].id, id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("run execute gate: an empty registry reads none and a non-string refuses echoed", () => {
  const empty = mkdtempSync(join(tmpdir(), "sam-run-execute-gate-"));
  const { root } = fresh();
  try {
    assert.deepEqual(listRunRequests(empty), []);
    assert.equal(runExecuteBlocker(empty, UNKNOWN), "Unknown run request \"" + UNKNOWN + "\". Run requests: none");
    assert.throws(() => findRunRequestForExecute(empty, UNKNOWN), /Run requests: none/);
    assert.equal(
      runExecuteBlocker(root, 42),
      "Unknown run request \"42\". Run requests: " + fullRegistry(root),
    );
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("run execute gate: the internal contracts stay", async () => {
  const { root, id, digest } = fresh();
  try {
    await assert.rejects(() => executeApprovedTestRun(root, UNKNOWN, digest), /ENOENT/);
    await assert.rejects(() => executeApprovedTestRun(root, id.toUpperCase(), digest), new Error("Invalid run ID"));
    // A resolved id with a wrong digest still dies on executeApprovedTestRun's own verdict, before any claim.
    await assert.rejects(() => executeApprovedTestRun(root, id, "0".repeat(64)), new Error("Run approval digest mismatch"));
    assert.equal(listRunRequests(root).length, 1);
    assert.equal(listRunRequests(root)[0].id, id);
    assert.ok(digest.length === 64);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
