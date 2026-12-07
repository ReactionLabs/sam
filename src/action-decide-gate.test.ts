import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actionDecideBlocker, decideAction, findActionToDecide, listActions, proposeAction, type ActionProposal } from "./actions.js";

// The action gate for the actions decide doors: the
// delete and revoke doors on every other registry read
// their registry through a fold-corrected ONE source,
// but `sam actions approve <id>` and `sam actions reject
// <id>` rode decideAction directly with a raw id and
// carried no description, so an unknown id - or a real
// pending id typed folded (upper-case, or without its
// hyphens) - died on the bare "Unknown action", naming
// nothing, at the doors where the owner exercises the
// ONE approval gate: the tap that executes. An
// already-decided id read the same dead end without
// naming the status it holds. Both CLI doors now resolve
// through actionDecideBlocker / findActionToDecide (the
// ONE source over the action registry for these doors):
// an exact pending id reads no blocker; an exact decided
// id refuses naming its status; anything else refuses
// with the value echoed and the PENDING actions named
// as the registry, each described ONLY by id and kind
// (a proposal's title and detail never enter a
// refusal), plus a fold correction when exactly one
// action id matches folded for case and separators.
// decideAction keeps its bare-error contract for
// internal callers - the seam stays as it is by design.

function fresh(): { root: string; first: ActionProposal; second: ActionProposal } {
  const root = mkdtempSync(join(tmpdir(), "sam-action-decide-gate-"));
  const first = proposeAction(root, { actor: "sam", kind: "note", title: "First gated title", detail: "first gated detail" });
  const second = proposeAction(root, { actor: "sam", kind: "law", title: "Second gated title", detail: "second gated detail" });
  return { root, first, second };
}

function registry(root: string): string {
  return listActions(root).filter(a => a.status === "pending").map(a => a.id + " (kind \"" + a.kind + "\")").join(", ");
}

test("action decide gate: an exact pending id reads no blocker and decides by the resolved id", async () => {
  const { root, first } = fresh();
  try {
    assert.equal(actionDecideBlocker(root, first.id), null);
    const target = findActionToDecide(root, first.id);
    assert.equal(target.id, first.id);
    const done = await decideAction(root, target.id, true);
    assert.equal(done.status, "done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action decide gate: an unknown id refuses naming the pending registry, with no title or detail", () => {
  const { root } = fresh();
  try {
    const blocker = actionDecideBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown action \"deadbeef-0000\". Pending actions: " + registry(root));
    assert.throws(() => findActionToDecide(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("gated title"), "no proposal title enters a refusal");
    assert.ok(!(blocker as string).includes("gated detail"), "no proposal detail enters a refusal");
    assert.equal(listActions(root).filter(a => a.status === "pending").length, 2, "nothing was decided");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action decide gate: a folded pending id is refused with the correction and nothing is decided", () => {
  const { root, first } = fresh();
  try {
    const folded = first.id.toUpperCase();
    const blocker = actionDecideBlocker(root, folded);
    assert.equal(blocker, "Unknown action \"" + folded + "\". Pending actions: " + registry(root) + ". Did you mean \"" + first.id + "\"?");
    assert.throws(() => findActionToDecide(root, folded), new Error(blocker as string));
    const noHyphens = first.id.replace(/-/g, "");
    assert.ok((actionDecideBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + first.id + "\"?"));
    assert.equal(listActions(root).find(a => a.id === first.id)?.status, "pending", "the folded attempt decided nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action decide gate: an already-decided id refuses naming its status", async () => {
  const { root, first, second } = fresh();
  try {
    await decideAction(root, first.id, false);
    const blocker = actionDecideBlocker(root, first.id);
    assert.equal(blocker, "Action \"" + first.id + "\" is already decided (status: rejected). Pending actions: " + second.id + " (kind \"law\")");
    assert.throws(() => findActionToDecide(root, first.id), new Error(blocker as string));
    assert.equal(listActions(root).find(a => a.id === second.id)?.status, "pending", "the refusal decided nothing else");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("action decide gate: an empty registry reads none pending, and decideAction keeps its contract", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-action-decide-gate-"));
  try {
    assert.equal(actionDecideBlocker(root, "nope"), "Unknown action \"nope\". Pending actions: none pending");
    await assert.rejects(() => decideAction(root, "nope", true), /Unknown action/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
