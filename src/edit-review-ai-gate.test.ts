import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editReviewAiBlocker, findEditProposalForReviewAi, inspectProposal, listEditProposals, proposeEdit } from "./file-edits.js";
import { reviewEditWithAi } from "./ai-edit-review.js";

// The edit proposal gate for the edit review-ai door:
// `sam edit review-ai <id>` rode reviewEditWithAi ->
// reviewEdit -> inspectProposal with a raw id, so an
// unknown well-formed UUID died on a raw filesystem
// ENOENT leaking the workspace path, and a real proposal
// id typed folded (upper-case) died on the bare "Invalid
// proposal ID", naming no registry and offering no fold
// correction, at the door the owner uses to get an
// independent advisory AI review of a proposed
// replacement. The CLI also checked model configuration
// before the id was ever resolved, so a wrong id on an
// unconfigured install died on a configuration error
// instead. The door now resolves through
// editReviewAiBlocker / findEditProposalForReviewAi (the
// ONE source over the edit proposal registry for this
// door, sharing the review door's registry logic so the
// two review doors can never drift) BEFORE any provider
// is constructed: an exact id reads no blocker (review-ai
// is advisory only; it never applies or writes the
// target); anything else refuses with the value echoed
// and the edit proposals named as the registry, each
// described ONLY by id and target path (a proposal's
// replacement content and digest never enter a refusal),
// plus a fold correction when exactly one proposal id
// matches folded for case and separators. inspectProposal
// and reviewEditWithAi keep their bare contracts for
// internal callers - the seam stays as it is by design.

const UNKNOWN = "deadbeef-0000-0000-0000-000000000000";

function fresh(): { root: string; id: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-edit-review-ai-gate-"));
  writeFileSync(join(root, "target.txt"), "original line\n", "utf8");
  const proposal = proposeEdit(root, "target.txt", "secret replacement content\n");
  return { root, id: proposal.id };
}

function fullRegistry(root: string): string {
  return listEditProposals(root)
    .map(p => p.id + " (path \"" + p.path + "\")")
    .join(", ");
}

test("edit review-ai gate: an exact id reads no blocker and resolves into the AI review", async () => {
  const { root, id } = fresh();
  try {
    assert.equal(editReviewAiBlocker(root, id), null);
    const found = findEditProposalForReviewAi(root, id);
    assert.equal(found.id, id);
    assert.equal(found.path, "target.txt");
    let calls = 0;
    const result = await reviewEditWithAi(root, found.id, "mock", {
      async complete() {
        calls++;
        return { message: { content: JSON.stringify({ verdict: "NO_CONCERNS", summary: "ok", findings: [] }) } };
      },
    });
    assert.equal(calls, 1);
    assert.equal(result.id, id);
    assert.match(result.approval, /advisory only/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit review-ai gate: an unknown id refuses naming the registry, described by id and path only", () => {
  const { root } = fresh();
  try {
    const blocker = editReviewAiBlocker(root, UNKNOWN);
    assert.equal(blocker, "Unknown edit proposal \"" + UNKNOWN + "\". Edit proposals: " + fullRegistry(root));
    assert.throws(() => findEditProposalForReviewAi(root, UNKNOWN), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret replacement"), "no replacement content enters a refusal");
    assert.ok(!(blocker as string).includes("digest"), "no digest enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit review-ai gate: a folded id refuses with the fold correction", () => {
  const { root, id } = fresh();
  try {
    const folded = id.toUpperCase();
    const blocker = editReviewAiBlocker(root, folded);
    assert.equal(blocker, "Unknown edit proposal \"" + folded + "\". Edit proposals: " + fullRegistry(root) + ". Did you mean \"" + id + "\"?");
    assert.throws(() => findEditProposalForReviewAi(root, folded), new Error(blocker as string));
    const noHyphens = id.replace(/-/g, "");
    assert.ok((editReviewAiBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + id + "\"?"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("edit review-ai gate: an empty registry reads none and a non-string refuses echoed", () => {
  const empty = mkdtempSync(join(tmpdir(), "sam-edit-review-ai-gate-"));
  const { root } = fresh();
  try {
    assert.equal(editReviewAiBlocker(empty, UNKNOWN), "Unknown edit proposal \"" + UNKNOWN + "\". Edit proposals: none");
    assert.throws(() => findEditProposalForReviewAi(empty, UNKNOWN), /Edit proposals: none/);
    assert.equal(
      editReviewAiBlocker(root, 42),
      "Unknown edit proposal \"42\". Edit proposals: " + fullRegistry(root),
    );
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("edit review-ai gate: the internal contracts stay", async () => {
  const { root, id } = fresh();
  try {
    assert.throws(() => inspectProposal(root, "bogus"), new Error("Invalid proposal ID"));
    await assert.rejects(
      reviewEditWithAi(root, UNKNOWN, "mock", { async complete() { throw new Error("Model must not be called"); } }),
      /ENOENT/,
    );
    assert.equal(inspectProposal(root, id).proposal.path, "target.txt");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
