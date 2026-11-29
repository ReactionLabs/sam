import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editReviewBlocker, findEditProposalForReview, inspectProposal, listEditProposals, proposeEdit } from "./file-edits.js";
import { reviewEdit } from "./edit-review.js";

// The edit proposal gate for the edit review door: `sam
// edit review <id>` rode reviewEdit -> inspectProposal
// with a raw id, so an unknown well-formed UUID died on a
// raw filesystem ENOENT leaking the workspace path, and a
// real proposal id typed folded (upper-case) died on the
// bare "Invalid proposal ID", naming no registry and
// offering no fold correction, at the door the owner uses
// to review a proposed replacement before deciding on it.
// The door now resolves through editReviewBlocker /
// findEditProposalForReview (the ONE source over the edit
// proposal registry for this door): an exact id reads no
// blocker (review is a pure read; it never writes the
// target); anything else refuses with the value echoed and
// the edit proposals named as the registry, each described
// ONLY by id and target path (a proposal's replacement
// content and digest never enter a refusal), plus a fold
// correction when exactly one proposal id matches folded
// for case and separators. inspectProposal keeps its bare
// contracts for internal callers - the seam stays as it
// is by design.

const UNKNOWN = "deadbeef-0000-0000-0000-000000000000";

function fresh(): { root: string; id: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-edit-review-gate-"));
  writeFileSync(join(root, "target.txt"), "original line\n", "utf8");
  const proposal = proposeEdit(root, "target.txt", "secret replacement content\n");
  return { root, id: proposal.id };
}

function fullRegistry(root: string): string {
  return listEditProposals(root)
    .map(p => p.id + " (path \"" + p.path + "\")")
    .join(", ");
}

test("edit review gate: an exact id reads no blocker and resolves", () => {
  const { root, id } = fresh();
  try {
    assert.equal(editReviewBlocker(root, id), null);
    const found = findEditProposalForReview(root, id);
    assert.equal(found.id, id);
    assert.equal(found.path, "target.txt");
    const review = reviewEdit(root, found.id);
    assert.equal(review.id, id);
    assert.equal(review.path, "target.txt");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit review gate: an unknown id refuses naming the registry, described by id and path only", () => {
  const { root } = fresh();
  try {
    const blocker = editReviewBlocker(root, UNKNOWN);
    assert.equal(blocker, "Unknown edit proposal \"" + UNKNOWN + "\". Edit proposals: " + fullRegistry(root));
    assert.throws(() => findEditProposalForReview(root, UNKNOWN), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret replacement"), "no replacement content enters a refusal");
    assert.ok(!(blocker as string).includes("digest"), "no digest enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit review gate: a folded id refuses with the fold correction", () => {
  const { root, id } = fresh();
  try {
    const folded = id.toUpperCase();
    const blocker = editReviewBlocker(root, folded);
    assert.equal(blocker, "Unknown edit proposal \"" + folded + "\". Edit proposals: " + fullRegistry(root) + ". Did you mean \"" + id + "\"?");
    assert.throws(() => findEditProposalForReview(root, folded), new Error(blocker as string));
    const noHyphens = id.replace(/-/g, "");
    assert.ok((editReviewBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + id + "\"?"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit review gate: an empty registry reads none and a non-string refuses echoed", () => {
  const empty = mkdtempSync(join(tmpdir(), "sam-edit-review-gate-"));
  const { root } = fresh();
  try {
    assert.equal(editReviewBlocker(empty, UNKNOWN), "Unknown edit proposal \"" + UNKNOWN + "\". Edit proposals: none");
    assert.throws(() => findEditProposalForReview(empty, UNKNOWN), /Edit proposals: none/);
    assert.equal(
      editReviewBlocker(root, 42),
      "Unknown edit proposal \"42\". Edit proposals: " + fullRegistry(root),
    );
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("edit review gate: the internal contracts stay", () => {
  const { root, id } = fresh();
  try {
    assert.throws(() => inspectProposal(root, "bogus"), new Error("Invalid proposal ID"));
    assert.throws(() => reviewEdit(root, UNKNOWN), /ENOENT/);
    assert.equal(inspectProposal(root, id).proposal.path, "target.txt");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
