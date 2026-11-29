import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  findSubagentForStatus, getSubagent, subagentStatusBlocker,
  type Subagent,
} from "./subagents.js";

// The sub-agent gate for the subagent status door: the
// cancel door gained its fold-corrected ONE source, but
// `sam subagent status <id>` still rode getSubagent
// directly with a raw id and carried no description, so
// an unknown id - or a real id typed folded (upper-case,
// or without its hyphens) - died on the bare "Unknown
// sub-agent: X", echoing the value but naming no
// registry and offering no fold correction, at the door
// an owner uses to inspect a helper SAM spawned
// invisibly. The CLI door now resolves through
// subagentStatusBlocker / findSubagentForStatus (the ONE
// source over the sub-agent registry for this door): an
// exact id in ANY state reads no blocker (status is a
// read, and a finished helper stays inspectable);
// anything else refuses with the value echoed and the
// sub-agents named as the registry, each described ONLY
// by id, profile, and status (a helper's prompt, result,
// and tool list never enter a refusal), plus a fold
// correction when exactly one sub-agent id matches
// folded for case and separators. The blocker reads
// through read() directly, so a refusal check never
// triggers the orphan sweep. getSubagent keeps its null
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
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-status-gate-"));
  seedRow(root, record(RUNNING_ID));
  seedRow(root, record(DONE_ID, { status: "done", result: "secret helper result", finishedAt: "2026-11-01T00:01:00.000Z" }));
  return root;
}

function fullRegistry(): string {
  return RUNNING_ID + " (profile \"sam\", status \"running\"), " + DONE_ID + " (profile \"sam\", status \"done\")";
}

test("subagent status gate: an exact running id reads no blocker and resolves", () => {
  const root = fresh();
  try {
    assert.equal(subagentStatusBlocker(root, RUNNING_ID), null);
    const target = findSubagentForStatus(root, RUNNING_ID);
    assert.equal(target.id, RUNNING_ID);
    assert.equal(target.status, "running");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent status gate: an exact terminal id reads no blocker - a finished helper stays inspectable", () => {
  const root = fresh();
  try {
    assert.equal(subagentStatusBlocker(root, DONE_ID), null);
    const target = findSubagentForStatus(root, DONE_ID);
    assert.equal(target.id, DONE_ID);
    assert.equal(target.status, "done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent status gate: an unknown id refuses naming the full registry, with no prompt, result, or tool list", () => {
  const root = fresh();
  try {
    const blocker = subagentStatusBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown sub-agent \"deadbeef-0000\". Sub-agents: " + fullRegistry());
    assert.throws(() => findSubagentForStatus(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret helper"), "no prompt or result enters a refusal");
    assert.ok(!(blocker as string).includes("sam_memory_list"), "no tool list enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent status gate: a folded id is refused with the correction, upper-case and without hyphens", () => {
  const root = fresh();
  try {
    const folded = RUNNING_ID.toUpperCase();
    const blocker = subagentStatusBlocker(root, folded);
    assert.equal(blocker, "Unknown sub-agent \"" + folded + "\". Sub-agents: " + fullRegistry() + ". Did you mean \"" + RUNNING_ID + "\"?");
    assert.throws(() => findSubagentForStatus(root, folded), new Error(blocker as string));
    const noHyphens = DONE_ID.replace(/-/g, "");
    assert.ok((subagentStatusBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + DONE_ID + "\"?"));
    assert.equal(subagentStatusBlocker(root, RUNNING_ID), null, "the folded attempts changed nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent status gate: an empty registry reads none, and getSubagent keeps its null contract", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-status-gate-"));
  try {
    assert.equal(subagentStatusBlocker(root, "nope"), "Unknown sub-agent \"nope\". Sub-agents: none");
    assert.equal(getSubagent(root, "nope"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
