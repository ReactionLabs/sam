import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatRelayBlocker, findChatForRelay } from "./chats.js";
import { relayChatBlocker } from "./relay.js";

// The chat gate for the relay door (refusal-class sweep,
// 2026-12-01): `sam relay --chat <id>` never resolved the
// id through the chat registry at all - the CLI action ran
// the FULL relay first (every route's model call spent,
// the relay ledger line written) and only then handed the
// raw id to ChatStore.add, which throws the bare "Chat not
// found", echoing not even the value, naming no registry
// and offering no fold correction - and because the throw
// precedes output(result), the answers the operator just
// paid for were never printed. A real chat id typed
// folded (upper-case, or without its hyphens) died the
// same way, after the same spend. The CLI door now
// resolves a GIVEN --chat FIRST through relayChatBlocker
// (the relay door's name in relay.ts) and findChatForRelay,
// over chatRelayBlocker in chats.ts - the chat registry's
// ONE source (the shared chatRegistryBlocker the show,
// read, and send doors ride, so the doors can never
// drift): an exact id in ANY state reads no blocker
// (resolution only - what ChatStore.add does with a
// resolved chat stays its own behavior); anything else
// refuses before any route is resolved, any model call
// is spent, any relay line is ledgered, or any message
// is stored, with the value echoed and the chats named
// as the registry, each described ONLY by id, profile,
// and state (a chat's title, its message content, and
// the relay prompt never enter a refusal), plus a fold
// correction when exactly one chat id matches folded
// for case and separators. ChatStore.add keeps its bare
// "Chat not found" contract for internal callers (every
// turn's message writes name their chat by
// construction) - the seam stays permissive by design.
// Writer-set grading: every stored chat's id was minted
// by ChatStore.create into the registry itself and
// chats are never deleted, so no stored chat is
// phantomed out by gating a GIVEN --chat.

function fresh(): { root: string; plainId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-relay-chat-gate-"));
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
  return { root, plainId, archivedId };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("relay chat gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, archivedId } = fresh();
  try {
    assert.equal(relayChatBlocker(root, plainId), null);
    assert.equal(chatRelayBlocker(root, plainId), null);
    assert.equal(relayChatBlocker(root, archivedId), null);
    assert.equal(findChatForRelay(root, plainId).id, plainId);
    assert.equal(findChatForRelay(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("relay chat gate: an unknown id names the registry and never a title or a message", () => {
  const { root } = fresh();
  try {
    const refusal = relayChatBlocker(root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForRelay(root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("relay chat gate: a folded real id refuses with the fold correction", () => {
  const { root, plainId } = fresh();
  try {
    const folded = plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      relayChatBlocker(root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?",
    );
    assert.throws(() => findChatForRelay(root, folded), new RegExp("Did you mean \"" + plainId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("relay chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-relay-chat-gate-"));
  try {
    assert.equal(relayChatBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("relay chat gate: the resolved id is the id the store writes ride", () => {
  const { root, plainId } = fresh();
  try {
    const resolved = findChatForRelay(root, plainId);
    const db = new ChatStore(root);
    try {
      db.add(resolved.id, "user", "the relay prompt");
      db.add(resolved.id, "assistant", "the side-by-side reply");
      const messages = db.messages(plainId);
      assert.deepEqual(messages.slice(-2).map(m => m.content), ["the relay prompt", "the side-by-side reply"]);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("relay chat gate: ChatStore.add keeps its bare contract for internal callers", () => {
  const { root } = fresh();
  try {
    const db = new ChatStore(root);
    try {
      assert.throws(() => db.add("nosuchchat", "user", "by-construction write"), /^Error: Chat not found$/);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
