import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editRejectBlocker, findEditProposalForReject, inspectProposal, listEditProposals, proposeEdit, rejectEdit } from "./file-edits.js";

// The edit proposal gate for the edit reject door:
// `sam edit reject <id>` rode rejectEdit ->
// inspectProposal with a raw id, so an unknown
// well-formed UUID died on a raw filesystem ENOENT
// leaking the workspace path, and a real proposal id
// typed folded (upper-case) died on the bare "Invalid
// proposal ID", naming no registry and offering no fold
// correction, at the door the owner uses to discard a
// proposed replacement without modifying its target. The
// door now resolves through editRejectBlocker /
// findEditProposalForReject (the ONE source over the
// edit proposal registry for this door, sharing the
// review doors' registry logic so all three edit doors
// can never drift): an exact id reads no blocker (the
// gate is resolution only - rejectEdit's own act of
// discarding the proposal stays the ONE source for the
// reject itself); anything else refuses with the value
// echoed and the edit proposals named as the registry,
// each described ONLY by id and target path (a
// proposal's replacement content and digest never enter
// a refusal), plus a fold correction when exactly one
// proposal id matches folded for case and separators.
// inspectProposal and rejectEdit keep their bare
// contracts for internal callers - the seam stays as it
// is by design.

const UNKNOWN = "deadbeef-0000-0000-0000-000000000000";

function fresh(): { root: string; id: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-edit-reject-gate-"));
  writeFileSync(join(root, "target.txt"), "original line\n", "utf8");
  const proposal = proposeEdit(root, "target.txt", "secret replacement content\n");
  return { root, id: proposal.id };
}

function fullRegistry(root: string): string {
  return listEditProposals(root)
    .map(p => p.id + " (path \"" + p.path + "\")")
    .join(", ");
}

test("edit reject gate: an exact id reads no blocker and resolves into the reject", () => {
  const { root, id } = fresh();
  try {
    assert.equal(editRejectBlocker(root, id), null);
    const found = findEditProposalForReject(root, id);
    assert.equal(found.id, id);
    assert.equal(found.path, "target.txt");
    const result = rejectEdit(root, found.id);
    assert.deepEqual(result, { rejected: true, id, path: "target.txt" });
    assert.deepEqual(listEditProposals(root), []);
    assert.equal(readFileSync(join(root, "target.txt"), "utf8"), "original line\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit reject gate: an unknown id refuses naming the registry, described by id and path only", () => {
  const { root, id } = fresh();
  try {
    const blocker = editRejectBlocker(root, UNKNOWN);
    assert.equal(blocker, "Unknown edit proposal \"" + UNKNOWN + "\". Edit proposals: " + fullRegistry(root));
    assert.throws(() => findEditProposalForReject(root, UNKNOWN), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret replacement"), "no replacement content enters a refusal");
    assert.ok(!(blocker as string).includes("digest"), "no digest enters a refusal");
    // A refused reject discards nothing.
    assert.equal(listEditProposals(root).length, 1);
    assert.equal(listEditProposals(root)[0].id, id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit reject gate: a folded id refuses with the fold correction and discards nothing", () => {
  const { root, id } = fresh();
  try {
    const folded = id.toUpperCase();
    const blocker = editRejectBlocker(root, folded);
    assert.equal(blocker, "Unknown edit proposal \"" + folded + "\". Edit proposals: " + fullRegistry(root) + ". Did you mean \"" + id + "\"?");
    assert.throws(() => findEditProposalForReject(root, folded), new Error(blocker as string));
    const noHyphens = id.replace(/-/g, "");
    assert.ok((editRejectBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + id + "\"?"));
    assert.equal(listEditProposals(root).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit reject gate: an empty registry reads none and a non-string refuses echoed", () => {
  const empty = mkdtempSync(join(tmpdir(), "sam-edit-reject-gate-"));
  const { root } = fresh();
  try {
    assert.equal(editRejectBlocker(empty, UNKNOWN), "Unknown edit proposal \"" + UNKNOWN + "\". Edit proposals: none");
    assert.throws(() => findEditProposalForReject(empty, UNKNOWN), /Edit proposals: none/);
    assert.equal(
      editRejectBlocker(root, 42),
      "Unknown edit proposal \"42\". Edit proposals: " + fullRegistry(root),
    );
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("edit reject gate: the internal contracts stay", () => {
  const { root, id } = fresh();
  try {
    assert.throws(() => inspectProposal(root, "bogus"), new Error("Invalid proposal ID"));
    assert.throws(() => rejectEdit(root, UNKNOWN), /ENOENT/);
    assert.throws(() => rejectEdit(root, id.toUpperCase()), new Error("Invalid proposal ID"));
    assert.equal(inspectProposal(root, id).proposal.path, "target.txt");
    assert.equal(listEditProposals(root).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
