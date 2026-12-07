import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatReactBlocker, findChatForReact, findMessageForReact, reactMessageBlocker, type ChatMessage } from "./chats.js";

// The two-registry gate for the chats react door
// (refusal-class sweep, 2026-11-29): `sam chats react
// <chat> <message> <emoji>` rode ChatStore.setReaction
// with both ids raw, then read the message back through
// ChatStore.messages - so a bogus or folded chat id died
// on the bare "Chat not found" from the read-back, and a
// bogus, folded, or foreign message id silently printed
// {set:false, message:null} with exit 0, a no-op that
// reads as a completed react. The CLI door now resolves
// FIRST through chatReactBlocker / findChatForReact in
// chats.ts, this door's names over the chat registry's
// ONE source (the shared chatRegistryBlocker the show,
// read, resume, send, reset, and resend doors ride, so
// the chats doors can never drift), then through
// reactMessageBlocker / findMessageForReact over the
// resolved chat's own messages: an exact id on either
// half reads no blocker (resolution only - "Invalid
// reaction" for a bad emoji stays setReaction's own
// answer for a resolved message); anything else refuses
// before any reaction is stamped or cleared, with
// refusals describing chats only by id, profile, and
// state and messages only by id and role (a chat's
// title and a message's content never enter a refusal),
// plus a fold correction on either half when exactly
// one matches. setReaction keeps its contract for
// internal callers (agent-turn's setReactionSafe and
// the dashboard badges construct their ids) - the seam
// stays as it is by design.

function chatRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function fresh(): { root: string; chatId: string; message: ChatMessage; otherChatId: string; otherMessage: ChatMessage } {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-react-gate-"));
  const db = new ChatStore(root);
  try {
    const chat = db.create("secret plain title", "second-shift");
    const message = db.add(chat.id, "user", "secret earlier content");
    const other = db.create("secret other title");
    const otherMessage = db.add(other.id, "assistant", "secret other content");
    return { root, chatId: chat.id, message, otherChatId: other.id, otherMessage };
  } finally { db.close(); }
}

function reactionOf(root: string, chatId: string, messageId: string): string | null {
  const db = new ChatStore(root);
  try { return db.messages(chatId).find(m => m.id === messageId)?.reaction ?? null; } finally { db.close(); }
}

test("chats react gate: exact ids read no blocker and resolve on both halves, in any state", () => {
  const { root, chatId, message, otherChatId } = fresh();
  try {
    assert.equal(chatReactBlocker(root, chatId), null);
    assert.equal(findChatForReact(root, chatId).id, chatId);
    assert.equal(reactMessageBlocker(root, chatId, message.id), null);
    assert.equal(findMessageForReact(root, chatId, message.id).id, message.id);
    const db = new ChatStore(root);
    try { db.archive(otherChatId, true); } finally { db.close(); }
    assert.equal(chatReactBlocker(root, otherChatId), null);
    assert.equal(findChatForReact(root, otherChatId).archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats react gate: an unknown chat refuses naming the chat registry, described by id, profile, and state only", () => {
  const { root, message } = fresh();
  try {
    const blocker = chatReactBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(root));
    assert.throws(() => findChatForReact(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret earlier content"), "no message content enters a refusal");
    assert.ok(!(blocker as string).includes(message.id), "the chat refusal does not reach for the message half");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats react gate: a folded chat id refuses with the fold correction", () => {
  const { root, chatId } = fresh();
  try {
    const upper = chatId.toUpperCase();
    const blocker = chatReactBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    const bare = chatId.replace(/-/g, "");
    assert.ok((chatReactBlocker(root, bare) as string).endsWith(". Did you mean \"" + chatId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats react gate: an unknown message refuses naming that chat's messages, described by id and role only", () => {
  const { root, chatId, message } = fresh();
  try {
    const blocker = reactMessageBlocker(root, chatId, "deadbeef-msg");
    assert.equal(blocker, "Unknown message \"deadbeef-msg\" for chat \"" + chatId + "\". Messages for this chat: " + message.id + " (role \"user\")");
    assert.throws(() => findMessageForReact(root, chatId, "deadbeef-msg"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret earlier content"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats react gate: a folded message id refuses with the fold correction, and another chat's message is not in this registry", () => {
  const { root, chatId, message, otherMessage } = fresh();
  try {
    const upper = message.id.toUpperCase();
    const blocker = reactMessageBlocker(root, chatId, upper);
    assert.ok((blocker as string).endsWith(". Did you mean \"" + message.id + "\"?"), "upper-case folded message corrects");
    const bare = message.id.replace(/-/g, "");
    assert.ok((reactMessageBlocker(root, chatId, bare) as string).endsWith(". Did you mean \"" + message.id + "\"?"), "separator-folded message corrects too");
    const cross = reactMessageBlocker(root, chatId, otherMessage.id);
    const crossRegistry = (cross as string).split("Messages for this chat: ")[1] ?? "";
    assert.ok(cross !== null && crossRegistry.includes(message.id) && !crossRegistry.includes(otherMessage.id), "a cross-chat message refuses naming only this chat's messages in the registry");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats react gate: a refused react stamps nothing and clears nothing", () => {
  const { root, chatId, message } = fresh();
  try {
    const db = new ChatStore(root);
    try { assert.equal(db.setReaction(chatId, message.id, "👀"), true); } finally { db.close(); }
    assert.notEqual(chatReactBlocker(root, chatId.toUpperCase()), null);
    assert.notEqual(reactMessageBlocker(root, chatId, "deadbeef-msg"), null);
    assert.notEqual(reactMessageBlocker(root, chatId, message.id.toUpperCase()), null);
    assert.equal(reactionOf(root, chatId, message.id), "👀", "the standing reaction survives every refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats react gate: the resolved ids ride the seam, and a bad emoji on a resolved message keeps the seam's own answer", () => {
  const { root, chatId, message } = fresh();
  try {
    const resolved = findChatForReact(root, chatId);
    const resolvedMessage = findMessageForReact(root, resolved.id, message.id);
    const db = new ChatStore(root);
    try {
      assert.equal(db.setReaction(resolved.id, resolvedMessage.id, "🎉"), true);
      assert.equal(db.messages(resolved.id).find(m => m.id === resolvedMessage.id)?.reaction, "🎉");
      assert.equal(db.setReaction(resolved.id, resolvedMessage.id, null), true, "the resolved clear lands too");
      // Resolution only: the gate reads no blocker for the
      // exact ids, and the seam's own refusal answers a
      // text "reaction".
      assert.equal(reactMessageBlocker(root, chatId, message.id), null);
      assert.throws(() => db.setReaction(resolved.id, resolvedMessage.id, "great"), /Invalid reaction/);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats react gate: setReaction keeps its bare contract for internal callers, and empty registries refuse plainly", () => {
  const { root, chatId, message } = fresh();
  try {
    const db = new ChatStore(root);
    try {
      // agent-turn and the dashboard ride the seam with ids
      // they construct; the seam's bare shapes are unchanged
      // by the door's gates: a foreign stamp is a quiet
      // false, and messages on an unknown chat still throws
      // the bare line for internal readers.
      assert.equal(db.setReaction("deadbeef-0000", message.id, "👀"), false);
      assert.equal(db.setReaction(chatId, "deadbeef-msg", "👀"), false);
      assert.throws(() => db.messages("deadbeef-0000"), /Chat not found/);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
  const empty = mkdtempSync(join(tmpdir(), "sam-chats-react-gate-empty-"));
  try {
    const db = new ChatStore(empty);
    let loneId = "";
    try { loneId = db.create("lone").id; } finally { db.close(); }
    assert.equal(reactMessageBlocker(empty, loneId, "deadbeef-msg"), "Unknown message \"deadbeef-msg\" for chat \"" + loneId + "\". Messages for this chat: none");
    assert.ok((reactMessageBlocker(empty, loneId, 42) as string).startsWith("Unknown message \"42\""), "a non-string message value refuses plainly");
    assert.equal(chatReactBlocker(empty, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(empty));
  } finally { rmSync(empty, { recursive: true, force: true }); }
});
