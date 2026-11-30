import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { findSubagentsForList, listSubagents, spawnSubagent, subagentListBlocker, type SubagentCompleter } from "./subagents.js";

// The read gate for the subagent list door: the sibling
// filter doors on this census (episodes list --profile,
// actions list --actor, activity --actor, deliveries list
// --profile) resolve a GIVEN name through their registry's
// ONE source before reading, but `sam subagent list
// --profile <name>` rode listSubagents with a raw name, so
// an unknown or folded profile read as a silent empty list
// with exit 0 - byte-identical to a registered profile that
// genuinely never hired a helper (live proof 2026-11-30:
// the live registry holds 9 helpers, all under sam, while
// DIP, nosuchprofile, "Second Shift", and the exact
// registered trading all printed []). The door now
// resolves a GIVEN --profile FIRST through
// subagentListBlocker / findSubagentsForList; no --profile
// still lists every profile. The registry's writer set IS
// the profile registry alone (every helper's profile is
// validated at the spawn doors or named by construction),
// so the activity ledger's fixed system actors (owner,
// operator) earn NO exemption here. The resolution runs
// BEFORE listSubagents on purpose: that read's orphan
// sweep can finish a stale running helper, so a refused
// list runs no sweep and creates no registry store.
// listSubagents keeps its permissive contract for internal
// callers (they name their profile by construction, or
// not at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-subagent-list-gate-")); }
const text = (content: string): SubagentCompleter => async () => ({ content, calls: [] });

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

async function plant(root: string, profile: string): Promise<void> {
  await spawnSubagent(root, { profile, prompt: "Summarize the inbox for the gate", tools: ["sam_memory_list"], rounds: 1, maxCalls: 1 }, { complete: text("Done") });
}

test("subagent list gate: sam and a registered profile read no blocker, and no profile lists every profile's helpers", async () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    await plant(root, "sam");
    await plant(root, "second-shift");
    assert.equal(subagentListBlocker(root, "sam"), null);
    assert.equal(subagentListBlocker(root, "second-shift"), null);
    assert.equal(findSubagentsForList(root, "sam").length, 1);
    assert.equal(findSubagentsForList(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent list gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = subagentListBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in subagent detail. Valid profiles: sam, second-shift");
    assert.throws(() => findSubagentsForList(root, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent list gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const foldedWords = subagentListBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in subagent detail. Valid profiles: sam, dip, second-shift. Did you mean \"second-shift\"?");
    const foldedCase = subagentListBlocker(root, "DIP");
    assert.equal(foldedCase, "Unknown profile \"DIP\" in subagent detail. Valid profiles: sam, dip, second-shift. Did you mean \"dip\"?");
    assert.throws(() => findSubagentsForList(root, "DIP"), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent list gate: the activity ledger's system actors refuse here - the registry's writers are profiles alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.match(subagentListBlocker(root, "owner") as string, /^Unknown profile "owner" in subagent detail\. Valid profiles: sam, second-shift$/);
    assert.match(subagentListBlocker(root, "operator") as string, /^Unknown profile "operator" in subagent detail\. Valid profiles: sam, second-shift$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent list gate: a profile's helpers read back through the resolved door, scoped to that profile alone", async () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    await plant(root, "sam");
    await plant(root, "second-shift");
    const scoped = findSubagentsForList(root, "second-shift");
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].profile, "second-shift");
    assert.equal(findSubagentsForList(root, "sam").length, 1);
    // A registered profile with no helpers reads a true empty list.
    register(root, "trading");
    assert.deepEqual(findSubagentsForList(root, "trading"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent list gate: a refused list creates no registry store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findSubagentsForList(root, "Second Shift"));
    assert.equal(existsSync(join(root, ".sam", "subagent-registry.db")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent list gate: listSubagents keeps its permissive contract for internal callers", async () => {
  const root = fresh();
  try {
    await plant(root, "sam");
    assert.equal(listSubagents(root).length, 1);
    assert.deepEqual(listSubagents(root, "nosuchprofile"), []);
    assert.deepEqual(listSubagents(root, "Second Shift"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
