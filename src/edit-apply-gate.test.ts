import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit, editApplyBlocker, findEditProposalForApply, listEditProposals, proposeEdit } from "./file-edits.js";

// The edit proposal gate for the edit apply door:
// `sam edit apply --id <uuid> --confirm <sha256>` rode
// applyEdit with a raw id, so an unknown well-formed
// UUID died on a raw filesystem ENOENT leaking the
// workspace path, and a real proposal id typed folded
// (upper-case) died on the bare "Invalid proposal ID
// or digest" (applyEdit's id regex is lower-case only
// and folds the id and digest verdicts into one line),
// naming no registry and offering no fold correction,
// at the door the owner uses to land a reviewed
// replacement onto its target - the one WRITING door
// in the edit family. The door now resolves through
// editApplyBlocker / findEditProposalForApply (the ONE
// source over the edit proposal registry for this
// door, sharing the sibling doors' registry logic so
// all four edit doors can never drift): an exact id
// reads no blocker (the gate is resolution only -
// applyEdit's own digest, integrity, and staleness
// checks stay the ONE source for whether a resolved
// proposal can be applied); anything else refuses with
// the value echoed and the edit proposals named as the
// registry, each described ONLY by id and target path
// (a proposal's replacement content and digest never
// enter a refusal), plus a fold correction when exactly
// one proposal id matches folded for case and
// separators. A refused apply writes nothing and
// consumes nothing. applyEdit keeps its bare contracts
// for internal callers - the seam stays as it is by
// design.

const UNKNOWN = "deadbeef-0000-0000-0000-000000000000";

function fresh(): { root: string; id: string; digest: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-edit-apply-gate-"));
  writeFileSync(join(root, "target.txt"), "original line\n", "utf8");
  const proposal = proposeEdit(root, "target.txt", "secret replacement content\n");
  return { root, id: proposal.id, digest: proposal.digest };
}

function fullRegistry(root: string): string {
  return listEditProposals(root)
    .map(p => p.id + " (path \"" + p.path + "\")")
    .join(", ");
}

test("edit apply gate: an exact id reads no blocker and resolves into the apply", () => {
  const { root, id, digest } = fresh();
  try {
    assert.equal(editApplyBlocker(root, id), null);
    const found = findEditProposalForApply(root, id);
    assert.equal(found.id, id);
    assert.equal(found.path, "target.txt");
    const result = applyEdit(root, found.id, digest);
    assert.equal(result.applied, true);
    assert.equal(result.path, "target.txt");
    assert.equal(readFileSync(join(root, "target.txt"), "utf8"), "secret replacement content\n");
    assert.deepEqual(listEditProposals(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit apply gate: an unknown id refuses naming the registry, described by id and path only, and writes nothing", () => {
  const { root, id } = fresh();
  try {
    const blocker = editApplyBlocker(root, UNKNOWN);
    assert.equal(blocker, "Unknown edit proposal \"" + UNKNOWN + "\". Edit proposals: " + fullRegistry(root));
    assert.throws(() => findEditProposalForApply(root, UNKNOWN), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret replacement"), "no replacement content enters a refusal");
    assert.ok(!(blocker as string).includes("digest"), "no digest enters a refusal");
    // A refused apply writes nothing and consumes nothing.
    assert.equal(readFileSync(join(root, "target.txt"), "utf8"), "original line\n");
    assert.equal(listEditProposals(root).length, 1);
    assert.equal(listEditProposals(root)[0].id, id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit apply gate: a folded id refuses with the fold correction and writes nothing", () => {
  const { root, id } = fresh();
  try {
    const folded = id.toUpperCase();
    const blocker = editApplyBlocker(root, folded);
    assert.equal(blocker, "Unknown edit proposal \"" + folded + "\". Edit proposals: " + fullRegistry(root) + ". Did you mean \"" + id + "\"?");
    assert.throws(() => findEditProposalForApply(root, folded), new Error(blocker as string));
    const noHyphens = id.replace(/-/g, "");
    assert.ok((editApplyBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + id + "\"?"));
    assert.equal(readFileSync(join(root, "target.txt"), "utf8"), "original line\n");
    assert.equal(listEditProposals(root).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit apply gate: an empty registry reads none and a non-string refuses echoed", () => {
  const empty = mkdtempSync(join(tmpdir(), "sam-edit-apply-gate-"));
  const { root } = fresh();
  try {
    assert.equal(editApplyBlocker(empty, UNKNOWN), "Unknown edit proposal \"" + UNKNOWN + "\". Edit proposals: none");
    assert.throws(() => findEditProposalForApply(empty, UNKNOWN), /Edit proposals: none/);
    assert.equal(
      editApplyBlocker(root, 42),
      "Unknown edit proposal \"42\". Edit proposals: " + fullRegistry(root),
    );
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("edit apply gate: the internal contracts stay", () => {
  const { root, id, digest } = fresh();
  try {
    assert.throws(() => applyEdit(root, UNKNOWN, digest), /ENOENT/);
    assert.throws(() => applyEdit(root, id.toUpperCase(), digest), new Error("Invalid proposal ID or digest"));
    // A resolved id with a wrong digest still dies on applyEdit's own verdict.
    assert.throws(() => applyEdit(root, id, "0".repeat(64)), /not approved/);
    assert.equal(readFileSync(join(root, "target.txt"), "utf8"), "original line\n");
    assert.equal(listEditProposals(root).length, 1);
    assert.equal(applyEdit(root, id, digest).applied, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
