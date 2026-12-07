import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatPinBlocker, findChatForPin } from "./chats.js";
import { pinManagedChat } from "./chat-manage.js";

// The chat gate for the chats pin and unpin doors
// (refusal-class sweep, 2026-11-30): `sam chats pin
// <id>` and `sam chats unpin <id>` are the next chats
// manage doors the census takes up after rename, and
// both rode pinManagedChat in chat-manage.ts with a
// raw id, so an unknown id - or a real chat id typed
// folded (upper-case, or without its hyphens) - died
// on requireManaged's bare "Chat not found: X": the
// value echoed, but no registry named and no fold
// correction offered, at the doors the owner uses to
// pin or unpin one of SAM's chats from the terminal.
// Pin and unpin are one seam with a boolean, so they
// share one gate: the CLI doors now resolve the chat
// FIRST through chatPinBlocker / findChatForPin in
// chats.ts, these doors' names over the chat
// registry's ONE source (the shared chatRegistryBlocker
// the show, read, resume, send, reset, resend, react,
// event, and rename doors ride, so the chats doors
// can never drift), and ride the resolved canonical
// id into pinManagedChat: an exact id in ANY state
// reads no blocker (resolution only - requireManaged's
// visitor refusal and its belongs-to refusal for a
// chat bound to another profile stay the manage seam's
// own answers for a resolved chat); anything else
// refuses before any chat is pinned or unpinned, with
// refusals describing chats only by id, profile, and
// state (a chat's title and message content never
// enter one), plus a fold correction when exactly one
// matches. pinManagedChat and requireManaged keep
// their bare contracts for internal callers (the
// sam_manage_chats own tool rides them with ids from
// its own turn) - the seam stays as it is by design.

function chatRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function fresh(): { root: string; chatId: string; otherChatId: string; boundChatId: string; visitorChatId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-pin-gate-"));
  const db = new ChatStore(root);
  try {
    const chat = db.create("secret plain title");
    db.add(chat.id, "user", "secret earlier content");
    const other = db.create("secret other title");
    const bound = db.create("secret bound title", "second-shift");
    const visitor = db.create("secret visitor title", "dip", { visitor: true });
    return { root, chatId: chat.id, otherChatId: other.id, boundChatId: bound.id, visitorChatId: visitor.id };
  } finally { db.close(); }
}

function pinnedOf(root: string, chatId: string): number {
  const db = new ChatStore(root);
  try { return (db.get(chatId) as { pinned?: number }).pinned ?? 0; } finally { db.close(); }
}

test("chats pin gate: an exact id reads no blocker and resolves, in any state", () => {
  const { root, chatId, otherChatId } = fresh();
  try {
    assert.equal(chatPinBlocker(root, chatId), null);
    assert.equal(findChatForPin(root, chatId).id, chatId);
    const db = new ChatStore(root);
    try { db.archive(otherChatId, true); } finally { db.close(); }
    assert.equal(chatPinBlocker(root, otherChatId), null);
    assert.equal(findChatForPin(root, otherChatId).archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin gate: an unknown chat refuses naming the chat registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatPinBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(root));
    assert.throws(() => findChatForPin(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret earlier content"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin gate: a folded chat id refuses with the fold correction", () => {
  const { root, chatId } = fresh();
  try {
    const upper = chatId.toUpperCase();
    const blocker = chatPinBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    const bare = chatId.replace(/-/g, "");
    assert.ok((chatPinBlocker(root, bare) as string).endsWith(". Did you mean \"" + chatId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin gate: a refused pin or unpin changes no pin state", () => {
  const { root, chatId } = fresh();
  try {
    assert.equal(pinnedOf(root, chatId), 0);
    assert.notEqual(chatPinBlocker(root, "deadbeef-0000"), null);
    assert.notEqual(chatPinBlocker(root, chatId.toUpperCase()), null);
    assert.equal(pinnedOf(root, chatId), 0, "no pin lands behind a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin gate: the resolved id rides the seam both ways, and the seam's own fences still answer for a resolved chat", () => {
  const { root, chatId, boundChatId, visitorChatId } = fresh();
  try {
    const resolved = findChatForPin(root, chatId);
    const pinned = pinManagedChat(root, "sam", resolved.id, true);
    assert.equal(pinned.id, chatId);
    assert.equal(pinnedOf(root, chatId), 1);
    const unpinned = pinManagedChat(root, "sam", findChatForPin(root, chatId).id, false);
    assert.equal(unpinned.id, chatId);
    assert.equal(pinnedOf(root, chatId), 0);
    // Resolution only: the manage seam's own fences still
    // refuse a resolved chat bound to another profile and
    // a resolved visitor chat, in the seam's own words.
    assert.equal(chatPinBlocker(root, boundChatId), null);
    assert.throws(() => pinManagedChat(root, "sam", findChatForPin(root, boundChatId).id, true), /belongs to profile 'second-shift', not 'sam'/);
    assert.equal(pinnedOf(root, boundChatId), 0, "the seam's refusal pinned nothing");
    assert.equal(chatPinBlocker(root, visitorChatId), null);
    assert.throws(() => pinManagedChat(root, "sam", findChatForPin(root, visitorChatId).id, true), /Visitor chats are not managed here/);
    assert.equal(pinnedOf(root, visitorChatId), 0, "the seam's refusal pinned nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin gate: pinManagedChat keeps its bare contract for internal callers, and an empty registry refuses plainly", () => {
  const { root } = fresh();
  try {
    // The sam_manage_chats own tool rides the seam with
    // ids from its own turn; the seam's bare shape is
    // unchanged by the doors' gate.
    assert.throws(() => pinManagedChat(root, "sam", "deadbeef-0000", true), /^Error: Chat not found: deadbeef-0000$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const empty = mkdtempSync(join(tmpdir(), "sam-chats-pin-gate-empty-"));
  try {
    assert.equal(chatPinBlocker(empty, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.ok((chatPinBlocker(empty, 42) as string).startsWith("Unknown chat \"42\""), "a non-string value refuses plainly");
  } finally { rmSync(empty, { recursive: true, force: true }); }
});
