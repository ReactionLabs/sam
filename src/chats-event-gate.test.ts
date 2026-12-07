import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatEventBlocker, findChatForEvent } from "./chats.js";

// The chat gate for the chats event door (refusal-class
// sweep, 2026-11-29): `sam chats event <chat-id>` gated
// its agent (chatEventProfileBlocker) and its kind
// (teamEventKindBlocker) but rode the chat id RAW into
// ChatStore.addEvent, so an unknown id - or a real chat
// id typed folded (upper-case, or without its hyphens) -
// died on the bare "Chat not found" from inside the
// seam's transaction, echoing not even the value, naming
// no registry and offering no fold correction, at the
// door the owner uses to record a team event into a
// chat's thread. The CLI door now resolves the chat
// FIRST, before the agent and kind gates, through
// chatEventBlocker / findChatForEvent in chats.ts, this
// door's names over the chat registry's ONE source (the
// shared chatRegistryBlocker the show, read, resume,
// send, reset, resend, and react doors ride, so the
// chats doors can never drift), and rides the resolved
// canonical id into addEvent: an exact id in ANY state
// reads no blocker (resolution only - the agent and
// kind gates and addEvent's own validation stay exactly
// as they were for a resolved chat); anything else
// refuses before any event is recorded, with refusals
// describing chats only by id, profile, and state (a
// chat's title and message content never enter one),
// plus a fold correction when exactly one matches.
// addEvent keeps its bare "Chat not found" contract for
// internal callers (the team runtime and orchestration
// writers construct their chat ids) - the seam stays
// as it is by design.

function chatRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function fresh(): { root: string; chatId: string; otherChatId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-event-gate-"));
  const db = new ChatStore(root);
  try {
    const chat = db.create("secret plain title", "second-shift");
    db.add(chat.id, "user", "secret earlier content");
    const other = db.create("secret other title");
    return { root, chatId: chat.id, otherChatId: other.id };
  } finally { db.close(); }
}

function eventCount(root: string, chatId: string): number {
  const db = new ChatStore(root);
  try { return db.events(chatId).length; } finally { db.close(); }
}

test("chats event gate: an exact id reads no blocker and resolves, in any state", () => {
  const { root, chatId, otherChatId } = fresh();
  try {
    assert.equal(chatEventBlocker(root, chatId), null);
    assert.equal(findChatForEvent(root, chatId).id, chatId);
    const db = new ChatStore(root);
    try { db.archive(otherChatId, true); } finally { db.close(); }
    assert.equal(chatEventBlocker(root, otherChatId), null);
    assert.equal(findChatForEvent(root, otherChatId).archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats event gate: an unknown chat refuses naming the chat registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatEventBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(root));
    assert.throws(() => findChatForEvent(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret earlier content"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats event gate: a folded chat id refuses with the fold correction", () => {
  const { root, chatId } = fresh();
  try {
    const upper = chatId.toUpperCase();
    const blocker = chatEventBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    const bare = chatId.replace(/-/g, "");
    assert.ok((chatEventBlocker(root, bare) as string).endsWith(". Did you mean \"" + chatId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats event gate: a refused event records nothing", () => {
  const { root, chatId } = fresh();
  try {
    assert.equal(eventCount(root, chatId), 0);
    assert.notEqual(chatEventBlocker(root, "deadbeef-0000"), null);
    assert.notEqual(chatEventBlocker(root, chatId.toUpperCase()), null);
    assert.equal(eventCount(root, chatId), 0, "no event lands behind a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats event gate: the resolved id rides the seam, and the seam's own gates still answer for a resolved chat", () => {
  const { root, chatId } = fresh();
  try {
    const resolved = findChatForEvent(root, chatId);
    const db = new ChatStore(root);
    try {
      const event = db.addEvent(resolved.id, "sam", "message", "Reporting in");
      assert.equal(event.chat_id, chatId);
      assert.equal(db.events(resolved.id).length, 1);
      // Resolution only: the kind gate still refuses a
      // folded kind on the resolved chat, and addEvent's
      // own validation still refuses a bad agent shape.
      assert.throws(() => db.addEvent(resolved.id, "sam", "Message" as never, "Hello"), /Did you mean "message"\?$/);
      assert.throws(() => db.addEvent(resolved.id, "../unsafe", "tool", "No"), /^Error: Invalid team event$/);
      assert.equal(db.events(resolved.id).length, 1, "the seam's refusals recorded nothing either");
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats event gate: addEvent keeps its bare contract for internal callers, and an empty registry refuses plainly", () => {
  const { root } = fresh();
  try {
    const db = new ChatStore(root);
    try {
      // The team runtime and orchestration ride the seam
      // with ids they construct; the seam's bare shape is
      // unchanged by the door's gate.
      assert.throws(() => db.addEvent("deadbeef-0000", "sam", "message", "Hello"), /^Error: Chat not found$/);
      assert.throws(() => db.events("deadbeef-0000"), /^Error: Chat not found$/);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
  const empty = mkdtempSync(join(tmpdir(), "sam-chats-event-gate-empty-"));
  try {
    assert.equal(chatEventBlocker(empty, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.ok((chatEventBlocker(empty, 42) as string).startsWith("Unknown chat \"42\""), "a non-string value refuses plainly");
  } finally { rmSync(empty, { recursive: true, force: true }); }
});
