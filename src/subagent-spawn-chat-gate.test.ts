import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatSubagentSpawnBlocker, findChatForSubagentSpawn } from "./chats.js";
import { listSubagents, spawnSubagent } from "./subagents.js";

// The chat gate for the subagent spawn --chat door
// (refusal-class sweep, 2026-12-01): `sam subagent spawn`
// gated its acting profile through subagentProfileBlocker
// and its --tools through subagentToolBlocker, but its
// --chat option (the chat the spawned helper's result is
// delivered into) passed the raw id into spawnSubagent,
// whose only chat check is ChatStore.get inside
// openSubagent - after the prompt, profile, parent, depth,
// concurrency, tool-narrowing, and budget checks - which
// throws the bare "Unknown chat", the value not even
// echoed, naming no registry and offering no fold
// correction (scratch proof 2026-12-01: --chat nosuchchat
// and the upper-case hyphenless fold of a planted chat
// both exited 1 on that bare line, and no helper was
// recorded for either). The CLI door now resolves a GIVEN
// --chat FIRST (after the profile and tool gates, before
// spawnSubagent) through chatSubagentSpawnBlocker /
// findChatForSubagentSpawn in chats.ts (the chat registry
// ONE source the show, read, send, relay, actions list,
// actions propose, engine propose, delegate, corrections
// check, background handoff, coding queue, engine queue,
// parallel queue, and background list doors ride) and
// rides only the resolved canonical id into the spawn.
// spawnSubagent keeps its bare contract for internal
// callers (the sam_spawn_subagent chat tool names its
// chat by construction from the speaking chat).
// Writer-set grading: every stored helper's chatId was
// validated at spawn time or named by construction, and
// chats are never deleted, so gating --chat phantoms out
// no stored record; the unfiltered lists still show every
// record.

function fresh(): { root: string; plainId: string; archivedId: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-spawn-chat-gate-"));
  const db = new ChatStore(root);
  let plainId = "";
  let archivedId = "";
  try {
    const plain = db.create("secret plain title", "second-shift");
    plainId = plain.id;
    db.add(plain.id, "user", "secret message content");
    const archived = db.create("secret archived title");
    archivedId = archived.id;
    db.add(archived.id, "user", "secret archived ask");
    db.archive(archived.id, true);
  } finally { db.close(); }
  return { root, plainId, archivedId, cleanup() { rmSync(root, { recursive: true, force: true }); } };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("subagent spawn chat gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  try {
    assert.equal(chatSubagentSpawnBlocker(f.root, f.plainId), null);
    assert.equal(chatSubagentSpawnBlocker(f.root, f.archivedId), null);
    assert.equal(findChatForSubagentSpawn(f.root, f.plainId).id, f.plainId);
    assert.equal(findChatForSubagentSpawn(f.root, f.archivedId).id, f.archivedId);
  } finally { f.cleanup(); }
});

test("subagent spawn chat gate: an unknown id names the registry and never a title or a message", () => {
  const f = fresh();
  try {
    const refusal = chatSubagentSpawnBlocker(f.root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(f.root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForSubagentSpawn(f.root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { f.cleanup(); }
});

test("subagent spawn chat gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  try {
    const folded = f.plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatSubagentSpawnBlocker(f.root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(f.root) + ". Did you mean \"" + f.plainId + "\"?",
    );
    assert.throws(() => findChatForSubagentSpawn(f.root, folded), new RegExp("Did you mean \"" + f.plainId + "\""));
  } finally { f.cleanup(); }
});

test("subagent spawn chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-subagent-spawn-chat-gate-"));
  try {
    assert.equal(chatSubagentSpawnBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("subagent spawn chat gate: spawnSubagent keeps its bare contract for internal callers", async () => {
  const f = fresh();
  try {
    await assert.rejects(
      spawnSubagent(f.root, { profile: "sam", prompt: "do the thing", chatId: "nosuchchat" }),
      /Unknown chat/,
    );
    assert.equal(listSubagents(f.root).length, 0);
  } finally { f.cleanup(); }
});
