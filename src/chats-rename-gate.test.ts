import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatRenameBlocker, findChatForRename } from "./chats.js";
import { renameManagedChat } from "./chat-manage.js";

// The chat gate for the chats rename door (refusal-class
// sweep, 2026-11-30): `sam chats rename <id> <title>` is
// the first of the chats manage doors (rename / pin /
// unpin / branch / archive / unarchive) the census takes
// up, and it rode renameManagedChat in chat-manage.ts
// with a raw id, so an unknown id - or a real chat id
// typed folded (upper-case, or without its hyphens) -
// died on requireManaged's bare "Chat not found: X":
// the value echoed, but no registry named and no fold
// correction offered, at the door the owner uses to
// retitle one of SAM's chats from the terminal. The CLI
// door now resolves the chat FIRST through
// chatRenameBlocker / findChatForRename in chats.ts,
// this door's names over the chat registry's ONE source
// (the shared chatRegistryBlocker the show, read,
// resume, send, reset, resend, react, and event doors
// ride, so the chats doors can never drift), and rides
// the resolved canonical id into renameManagedChat: an
// exact id in ANY state reads no blocker (resolution
// only - requireManaged's visitor refusal and its
// belongs-to refusal for a chat bound to another
// profile stay the manage seam's own answers for a
// resolved chat); anything else refuses before any
// chat is retitled, with refusals describing chats
// only by id, profile, and state (a chat's title and
// message content never enter one), plus a fold
// correction when exactly one matches.
// renameManagedChat and requireManaged keep their bare
// contracts for internal callers (the sam_manage_chats
// own tool rides them with ids from its own turn) -
// the seam stays as it is by design.

function chatRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function fresh(): { root: string; chatId: string; otherChatId: string; boundChatId: string; visitorChatId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-rename-gate-"));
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

function titleOf(root: string, chatId: string): string {
  const db = new ChatStore(root);
  try { return (db.get(chatId) as { title: string }).title; } finally { db.close(); }
}

test("chats rename gate: an exact id reads no blocker and resolves, in any state", () => {
  const { root, chatId, otherChatId } = fresh();
  try {
    assert.equal(chatRenameBlocker(root, chatId), null);
    assert.equal(findChatForRename(root, chatId).id, chatId);
    const db = new ChatStore(root);
    try { db.archive(otherChatId, true); } finally { db.close(); }
    assert.equal(chatRenameBlocker(root, otherChatId), null);
    assert.equal(findChatForRename(root, otherChatId).archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename gate: an unknown chat refuses naming the chat registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatRenameBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(root));
    assert.throws(() => findChatForRename(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret earlier content"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename gate: a folded chat id refuses with the fold correction", () => {
  const { root, chatId } = fresh();
  try {
    const upper = chatId.toUpperCase();
    const blocker = chatRenameBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    const bare = chatId.replace(/-/g, "");
    assert.ok((chatRenameBlocker(root, bare) as string).endsWith(". Did you mean \"" + chatId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename gate: a refused rename retitles nothing", () => {
  const { root, chatId } = fresh();
  try {
    assert.equal(titleOf(root, chatId), "secret plain title");
    assert.notEqual(chatRenameBlocker(root, "deadbeef-0000"), null);
    assert.notEqual(chatRenameBlocker(root, chatId.toUpperCase()), null);
    assert.equal(titleOf(root, chatId), "secret plain title", "no retitle lands behind a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename gate: the resolved id rides the seam, and the seam's own fences still answer for a resolved chat", () => {
  const { root, chatId, boundChatId, visitorChatId } = fresh();
  try {
    const resolved = findChatForRename(root, chatId);
    const renamed = renameManagedChat(root, "sam", resolved.id, "A clearer name");
    assert.equal(renamed.id, chatId);
    assert.equal(titleOf(root, chatId), "A clearer name");
    // Resolution only: the manage seam's own fences still
    // refuse a resolved chat bound to another profile and
    // a resolved visitor chat, in the seam's own words.
    assert.equal(chatRenameBlocker(root, boundChatId), null);
    assert.throws(() => renameManagedChat(root, "sam", findChatForRename(root, boundChatId).id, "Nope"), /belongs to profile 'second-shift', not 'sam'/);
    assert.equal(titleOf(root, boundChatId), "secret bound title", "the seam's refusal retitled nothing");
    assert.equal(chatRenameBlocker(root, visitorChatId), null);
    assert.throws(() => renameManagedChat(root, "sam", findChatForRename(root, visitorChatId).id, "Nope"), /Visitor chats are not managed here/);
    assert.equal(titleOf(root, visitorChatId), "secret visitor title", "the seam's refusal retitled nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename gate: renameManagedChat keeps its bare contract for internal callers, and an empty registry refuses plainly", () => {
  const { root } = fresh();
  try {
    // The sam_manage_chats own tool rides the seam with
    // ids from its own turn; the seam's bare shape is
    // unchanged by the door's gate.
    assert.throws(() => renameManagedChat(root, "sam", "deadbeef-0000", "Nope"), /^Error: Chat not found: deadbeef-0000$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const empty = mkdtempSync(join(tmpdir(), "sam-chats-rename-gate-empty-"));
  try {
    assert.equal(chatRenameBlocker(empty, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.ok((chatRenameBlocker(empty, 42) as string).startsWith("Unknown chat \"42\""), "a non-string value refuses plainly");
  } finally { rmSync(empty, { recursive: true, force: true }); }
});
