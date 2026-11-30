import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatArchiveBlocker, findChatForArchive } from "./chats.js";
import { archiveManagedChat, unarchiveManagedChat } from "./chat-manage.js";

// The chat gate for the chats archive and unarchive
// doors (refusal-class sweep, 2026-11-30): `sam chats
// archive <id>` and `sam chats unarchive <id>` are the
// last chats manage doors the census takes up, and
// both rode archiveManagedChat / unarchiveManagedChat
// in chat-manage.ts with a raw id, so an unknown id -
// or a real chat id typed folded (upper-case, or
// without its hyphens) - died on requireManaged's bare
// "Chat not found: X": the value echoed, but no
// registry named and no fold correction offered, at
// the doors the owner uses to retire or restore one of
// SAM's chats from the terminal. Archive and unarchive
// are ONE seam over the archived flag, so they share
// ONE gate: the CLI doors now resolve the chat FIRST
// through chatArchiveBlocker / findChatForArchive in
// chats.ts, these doors' names over the chat registry's
// ONE source (the shared chatRegistryBlocker the show,
// read, resume, send, reset, resend, react, event,
// rename, pin, and branch doors ride, so the chats
// doors can never drift), and ride the resolved
// canonical id into archiveManagedChat /
// unarchiveManagedChat: an exact id in ANY state reads
// no blocker (resolution only - requireManaged's
// visitor refusal and its belongs-to refusal for a chat
// bound to another profile stay the manage seam's own
// answers for a resolved chat); anything else refuses
// before any chat is archived or unarchived, with
// refusals describing chats only by id, profile, and
// state (a chat's title and message content never enter
// one), plus a fold correction when exactly one matches.
// archiveManagedChat, unarchiveManagedChat, and
// requireManaged keep their bare contracts for internal
// callers (the sam_manage_chats own tool and the chat
// organize pass ride them with ids from their own turns)
// - the seam stays as it is by design. With this gate
// the chats manage family is fully gated at the CLI door.

function chatRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function fresh(): { root: string; chatId: string; otherChatId: string; boundChatId: string; visitorChatId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-archive-gate-"));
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

function archivedState(root: string, id: string): number {
  const db = new ChatStore(root);
  try { return db.get(id)?.archived ?? -1; } finally { db.close(); }
}

test("chats archive gate: an exact id reads no blocker and resolves, in any state", () => {
  const { root, chatId, otherChatId } = fresh();
  try {
    assert.equal(chatArchiveBlocker(root, chatId), null);
    assert.equal(findChatForArchive(root, chatId).id, chatId);
    const db = new ChatStore(root);
    try { db.archive(otherChatId, true); } finally { db.close(); }
    assert.equal(chatArchiveBlocker(root, otherChatId), null);
    assert.equal(findChatForArchive(root, otherChatId).archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive gate: an unknown chat refuses naming the chat registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatArchiveBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(root));
    assert.throws(() => findChatForArchive(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret earlier content"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive gate: a folded chat id refuses with the fold correction", () => {
  const { root, chatId } = fresh();
  try {
    const upper = chatId.toUpperCase();
    const blocker = chatArchiveBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    const bare = chatId.replace(/-/g, "");
    assert.ok((chatArchiveBlocker(root, bare) as string).endsWith(". Did you mean \"" + chatId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive gate: a refused archive or unarchive changes no archived state", () => {
  const { root, chatId } = fresh();
  try {
    assert.equal(archivedState(root, chatId), 0);
    assert.notEqual(chatArchiveBlocker(root, "deadbeef-0000"), null);
    assert.notEqual(chatArchiveBlocker(root, chatId.toUpperCase()), null);
    assert.equal(archivedState(root, chatId), 0, "no archive lands behind a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive gate: the resolved id rides the seam, and the seam's own fences still answer for a resolved chat", () => {
  const { root, chatId, boundChatId, visitorChatId } = fresh();
  try {
    const archived = archiveManagedChat(root, "sam", findChatForArchive(root, chatId).id);
    assert.equal(archived.archived, 1);
    assert.equal(archivedState(root, chatId), 1);
    const restored = unarchiveManagedChat(root, "sam", findChatForArchive(root, chatId).id);
    assert.equal(restored.archived, 0);
    assert.equal(archivedState(root, chatId), 0);
    // Resolution only: the manage seam's own fences still
    // refuse a resolved chat bound to another profile and
    // a resolved visitor chat, in the seam's own words.
    assert.equal(chatArchiveBlocker(root, boundChatId), null);
    assert.throws(() => archiveManagedChat(root, "sam", findChatForArchive(root, boundChatId).id), /belongs to profile 'second-shift', not 'sam'/);
    assert.throws(() => unarchiveManagedChat(root, "sam", findChatForArchive(root, boundChatId).id), /belongs to profile 'second-shift', not 'sam'/);
    assert.equal(chatArchiveBlocker(root, visitorChatId), null);
    assert.throws(() => archiveManagedChat(root, "sam", findChatForArchive(root, visitorChatId).id), /Visitor chats are not managed here/);
    assert.throws(() => unarchiveManagedChat(root, "sam", findChatForArchive(root, visitorChatId).id), /Visitor chats are not managed here/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive gate: archiveManagedChat and unarchiveManagedChat keep their bare contracts for internal callers, and an empty registry refuses plainly", () => {
  const { root } = fresh();
  try {
    // The sam_manage_chats own tool and the chat organize
    // pass ride the seam with ids from their own turns;
    // the seam's bare shape is unchanged by the door's gate.
    assert.throws(() => archiveManagedChat(root, "sam", "deadbeef-0000"), /^Error: Chat not found: deadbeef-0000$/);
    assert.throws(() => unarchiveManagedChat(root, "sam", "deadbeef-0000"), /^Error: Chat not found: deadbeef-0000$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const empty = mkdtempSync(join(tmpdir(), "sam-chats-archive-gate-empty-"));
  try {
    assert.equal(chatArchiveBlocker(empty, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.ok((chatArchiveBlocker(empty, 42) as string).startsWith("Unknown chat \"42\""), "a non-string value refuses plainly");
  } finally { rmSync(empty, { recursive: true, force: true }); }
});
