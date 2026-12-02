import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  findSubagentForSpawnParent, getSubagent, subagentSpawnParentBlocker,
  type Subagent,
} from "./subagents.js";

// The sub-agent gate for the subagent spawn door's
// --parent option: the status and cancel doors ride
// their fold-corrected ONE sources over the sub-agent
// registry, but `sam subagent spawn --parent <id>`
// passed the parent id raw into spawnSubagent /
// openSubagent - and into the --tools parent lookup,
// which silently skipped the tool gate when the parent
// resolved to nothing - so an unknown id, or a real
// parent id typed folded (upper-case, or without its
// hyphens), died on the bare "Unknown parent
// sub-agent", echoing no value, naming no registry,
// and offering no fold correction, at the door the
// owner uses to hire a helper under an existing helper
// by hand. The CLI door now resolves a GIVEN --parent
// through subagentSpawnParentBlocker /
// findSubagentForSpawnParent (the ONE source over the
// sub-agent registry for this door) FIRST, riding only
// the resolved canonical id into both the --tools
// parent lookup and spawnSubagent: an exact id in ANY
// state reads no blocker (a finished parent can still
// be named; openSubagent's standing profile-mismatch,
// depth-cap, and concurrency-cap refusals keep
// answering for a resolved parent); anything else
// refuses with the value echoed and the sub-agents
// named as the registry, each described ONLY by id,
// profile, and status (a helper's prompt, result, and
// tool list never enter a refusal), plus a fold
// correction when exactly one sub-agent id matches
// folded for case and separators. The blocker reads
// through read() directly, so a refusal check never
// triggers the orphan sweep. openSubagent keeps its
// bare-error contract for internal callers (the
// sam_spawn_subagent chat tool names its parent by
// construction via currentParentId) - the seam stays
// as it is by design. The writer set is graded below:
// every sub-agent record was created by openSubagent
// with a journal loop id and records are never deleted
// (status flips only), so no stored parent is
// phantomed out by this gate.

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
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-spawn-parent-gate-"));
  seedRow(root, record(RUNNING_ID));
  seedRow(root, record(DONE_ID, { status: "done", result: "secret helper result", finishedAt: "2026-11-01T00:01:00.000Z" }));
  return root;
}

function fullRegistry(): string {
  return RUNNING_ID + " (profile \"sam\", status \"running\"), " + DONE_ID + " (profile \"sam\", status \"done\")";
}

test("subagent spawn parent gate: an exact running id reads no blocker and resolves", () => {
  const root = fresh();
  try {
    assert.equal(subagentSpawnParentBlocker(root, RUNNING_ID), null);
    const target = findSubagentForSpawnParent(root, RUNNING_ID);
    assert.equal(target.id, RUNNING_ID);
    assert.equal(target.status, "running");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent spawn parent gate: an exact terminal id reads no blocker - a finished parent can still be named", () => {
  const root = fresh();
  try {
    assert.equal(subagentSpawnParentBlocker(root, DONE_ID), null);
    const target = findSubagentForSpawnParent(root, DONE_ID);
    assert.equal(target.id, DONE_ID);
    assert.equal(target.status, "done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent spawn parent gate: an unknown id refuses naming the full registry, with no prompt, result, or tool list", () => {
  const root = fresh();
  try {
    const blocker = subagentSpawnParentBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown parent sub-agent \"deadbeef-0000\". Sub-agents: " + fullRegistry());
    assert.throws(() => findSubagentForSpawnParent(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret helper"), "no prompt or result enters a refusal");
    assert.ok(!(blocker as string).includes("sam_memory_list"), "no tool list enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent spawn parent gate: a folded id is refused with the correction, upper-case and without hyphens", () => {
  const root = fresh();
  try {
    const folded = RUNNING_ID.toUpperCase();
    const blocker = subagentSpawnParentBlocker(root, folded);
    assert.equal(blocker, "Unknown parent sub-agent \"" + folded + "\". Sub-agents: " + fullRegistry() + ". Did you mean \"" + RUNNING_ID + "\"?");
    assert.throws(() => findSubagentForSpawnParent(root, folded), new Error(blocker as string));
    const noHyphens = DONE_ID.replace(/-/g, "");
    assert.ok((subagentSpawnParentBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + DONE_ID + "\"?"));
    assert.equal(subagentSpawnParentBlocker(root, RUNNING_ID), null, "the folded attempts changed nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent spawn parent gate: an empty registry reads none, and getSubagent keeps its null contract", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-spawn-parent-gate-"));
  try {
    assert.equal(subagentSpawnParentBlocker(root, "nope"), "Unknown parent sub-agent \"nope\". Sub-agents: none");
    assert.equal(getSubagent(root, "nope"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent spawn parent gate: the writer set - a stored record in every state resolves as a parent by its exact id", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-spawn-parent-gate-"));
  try {
    const states: Subagent["status"][] = ["running", "done", "failed", "cancelled", "interrupted"];
    states.forEach((status, i) => {
      const id = "cccccccc-3333-4333-8333-" + String(i).padStart(12, "0");
      seedRow(root, record(id, { status }));
      assert.equal(subagentSpawnParentBlocker(root, id), null, "a stored " + status + " parent is never phantomed out");
      assert.equal(findSubagentForSpawnParent(root, id).status, status);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
