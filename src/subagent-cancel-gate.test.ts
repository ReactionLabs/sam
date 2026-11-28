import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  cancelSubagent, findSubagentToCancel, subagentCancelBlocker,
  type Subagent,
} from "./subagents.js";

// The sub-agent gate for the subagent cancel door: the
// delete and decide doors on every other registry read
// their registry through a fold-corrected ONE source,
// but `sam subagent cancel <id>` rode cancelSubagent
// directly with a raw id and carried no description, so
// an unknown id - or a real running id typed folded
// (upper-case, or without its hyphens) - died on the
// bare "Unknown sub-agent: X", echoing the value but
// naming no registry and offering no fold correction,
// at the door that kills a running helper. An
// already-terminal id read the same dead end without
// naming what can be cancelled. The CLI door now
// resolves through subagentCancelBlocker /
// findSubagentToCancel (the ONE source over the
// sub-agent registry for this door): an exact running
// id reads no blocker; an exact terminal id refuses
// naming its status; anything else refuses with the
// value echoed and the RUNNING sub-agents named as the
// registry, each described ONLY by id, profile, and
// status (a helper's prompt, result, and tool list
// never enter a refusal), plus a fold correction when
// exactly one sub-agent id matches folded for case and
// separators. The blocker reads through read()
// directly, so a refusal check never triggers the
// orphan sweep. cancelSubagent keeps its bare-error
// contract for internal callers - the seam stays as it
// is by design.

function record(id: string, extra: Partial<Subagent> = {}): Subagent {
  return {
    id, profile: "sam", parentId: null, depth: 1, prompt: "secret helper prompt", tools: ["sam_memory_list"],
    budget: { rounds: 1, maxCalls: 1 }, status: "running", result: null, loopId: null,
    createdAt: "2026-11-01T00:00:00.000Z", finishedAt: null, chatId: null,
    role: "research", quiet: false, ...extra,
  };
}

function seedRow(root: string, item: Subagent): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "subagent-registry.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS subagents (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    db.prepare("INSERT OR REPLACE INTO subagents (id, data) VALUES (?, ?)").run(item.id, JSON.stringify(item));
  } finally { db.close(); }
}

const RUNNING_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const DONE_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-cancel-gate-"));
  seedRow(root, record(RUNNING_ID));
  seedRow(root, record(DONE_ID, { status: "done", result: "secret helper result", finishedAt: "2026-11-01T00:01:00.000Z" }));
  return root;
}

function runningRegistry(): string {
  return RUNNING_ID + " (profile \"sam\", status \"running\")";
}

test("subagent cancel gate: an exact running id reads no blocker and cancels by the resolved id", () => {
  const root = fresh();
  try {
    assert.equal(subagentCancelBlocker(root, RUNNING_ID), null);
    const target = findSubagentToCancel(root, RUNNING_ID);
    assert.equal(target.id, RUNNING_ID);
    const cancelled = cancelSubagent(root, target.id);
    assert.equal(cancelled.status, "cancelled");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent cancel gate: an unknown id refuses naming the running registry, with no prompt or result", () => {
  const root = fresh();
  try {
    const blocker = subagentCancelBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown sub-agent \"deadbeef-0000\". Running sub-agents: " + runningRegistry());
    assert.throws(() => findSubagentToCancel(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret helper"), "no prompt or result enters a refusal");
    assert.ok(!(blocker as string).includes("sam_memory_list"), "no tool list enters a refusal");
    assert.equal(subagentCancelBlocker(root, RUNNING_ID), null, "nothing was cancelled");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent cancel gate: a folded running id is refused with the correction and nothing is cancelled", () => {
  const root = fresh();
  try {
    const folded = RUNNING_ID.toUpperCase();
    const blocker = subagentCancelBlocker(root, folded);
    assert.equal(blocker, "Unknown sub-agent \"" + folded + "\". Running sub-agents: " + runningRegistry() + ". Did you mean \"" + RUNNING_ID + "\"?");
    assert.throws(() => findSubagentToCancel(root, folded), new Error(blocker as string));
    const noHyphens = RUNNING_ID.replace(/-/g, "");
    assert.ok((subagentCancelBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + RUNNING_ID + "\"?"));
    assert.equal(subagentCancelBlocker(root, RUNNING_ID), null, "the folded attempts cancelled nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent cancel gate: an already-terminal id refuses naming its status", () => {
  const root = fresh();
  try {
    const blocker = subagentCancelBlocker(root, DONE_ID);
    assert.equal(blocker, "Sub-agent \"" + DONE_ID + "\" is already done and cannot be cancelled. Running sub-agents: " + runningRegistry());
    assert.throws(() => findSubagentToCancel(root, DONE_ID), new Error(blocker as string));
    assert.equal(subagentCancelBlocker(root, RUNNING_ID), null, "the refusal cancelled nothing else");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent cancel gate: an empty registry reads none running, and cancelSubagent keeps its contract", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-cancel-gate-"));
  try {
    assert.equal(subagentCancelBlocker(root, "nope"), "Unknown sub-agent \"nope\". Running sub-agents: none running");
    assert.throws(() => cancelSubagent(root, "nope"), /Unknown sub-agent/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
