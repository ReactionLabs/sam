import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatBranchBlocker, findChatForBranch } from "./chats.js";
import { branchManagedChat } from "./chat-manage.js";

// The chat gate for the chats branch door
// (refusal-class sweep, 2026-11-30): `sam chats branch
// <id> <title>` is the next chats manage door the
// census takes up after pin/unpin, and it rode
// branchManagedChat in chat-manage.ts with a raw id,
// so an unknown id - or a real chat id typed folded
// (upper-case, or without its hyphens) - died on
// requireManaged's bare "Chat not found: X": the
// value echoed, but no registry named and no fold
// correction offered, at the door the owner uses to
// branch one of SAM's chats from the terminal. The
// CLI door now resolves the chat FIRST through
// chatBranchBlocker / findChatForBranch in chats.ts,
// this door's names over the chat registry's ONE
// source (the shared chatRegistryBlocker the show,
// read, resume, send, reset, resend, react, event,
// rename, and pin doors ride, so the chats doors can
// never drift), and rides the resolved canonical id
// into branchManagedChat: an exact id in ANY state
// reads no blocker (resolution only - requireManaged's
// visitor refusal and its belongs-to refusal for a
// chat bound to another profile stay the manage seam's
// own answers for a resolved chat); anything else
// refuses before any chat is branched, with refusals
// describing chats only by id, profile, and state (a
// chat's title and message content never enter one),
// plus a fold correction when exactly one matches.
// branchManagedChat and requireManaged keep their
// bare contracts for internal callers (the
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
  const root = mkdtempSync(join(tmpdir(), "sam-chats-branch-gate-"));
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

function chatCount(root: string): number {
  const db = new ChatStore(root);
  try { return db.list({ includeArchived: true }).length; } finally { db.close(); }
}

test("chats branch gate: an exact id reads no blocker and resolves, in any state", () => {
  const { root, chatId, otherChatId } = fresh();
  try {
    assert.equal(chatBranchBlocker(root, chatId), null);
    assert.equal(findChatForBranch(root, chatId).id, chatId);
    const db = new ChatStore(root);
    try { db.archive(otherChatId, true); } finally { db.close(); }
    assert.equal(chatBranchBlocker(root, otherChatId), null);
    assert.equal(findChatForBranch(root, otherChatId).archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch gate: an unknown chat refuses naming the chat registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatBranchBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(root));
    assert.throws(() => findChatForBranch(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret earlier content"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch gate: a folded chat id refuses with the fold correction", () => {
  const { root, chatId } = fresh();
  try {
    const upper = chatId.toUpperCase();
    const blocker = chatBranchBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    const bare = chatId.replace(/-/g, "");
    assert.ok((chatBranchBlocker(root, bare) as string).endsWith(". Did you mean \"" + chatId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch gate: a refused branch creates no chat", () => {
  const { root, chatId } = fresh();
  try {
    const before = chatCount(root);
    assert.notEqual(chatBranchBlocker(root, "deadbeef-0000"), null);
    assert.notEqual(chatBranchBlocker(root, chatId.toUpperCase()), null);
    assert.equal(chatCount(root), before, "no branch lands behind a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch gate: the resolved id rides the seam, and the seam's own fences still answer for a resolved chat", () => {
  const { root, chatId, boundChatId, visitorChatId } = fresh();
  try {
    const before = chatCount(root);
    const resolved = findChatForBranch(root, chatId);
    const branch = branchManagedChat(root, "sam", resolved.id, "Zebra branch");
    assert.notEqual(branch.id, chatId);
    assert.equal(branch.parent_chat_id, chatId);
    assert.equal(branch.title, "Zebra branch");
    assert.equal(chatCount(root), before + 1, "exactly one branch chat is created");
    // Resolution only: the manage seam's own fences still
    // refuse a resolved chat bound to another profile and
    // a resolved visitor chat, in the seam's own words.
    assert.equal(chatBranchBlocker(root, boundChatId), null);
    assert.throws(() => branchManagedChat(root, "sam", findChatForBranch(root, boundChatId).id, "Nope"), /belongs to profile 'second-shift', not 'sam'/);
    assert.equal(chatCount(root), before + 1, "the seam's refusal branched nothing");
    assert.equal(chatBranchBlocker(root, visitorChatId), null);
    assert.throws(() => branchManagedChat(root, "sam", findChatForBranch(root, visitorChatId).id, "Nope"), /Visitor chats are not managed here/);
    assert.equal(chatCount(root), before + 1, "the seam's refusal branched nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch gate: branchManagedChat keeps its bare contract for internal callers, and an empty registry refuses plainly", () => {
  const { root } = fresh();
  try {
    // The sam_manage_chats own tool rides the seam with
    // ids from its own turn; the seam's bare shape is
    // unchanged by the door's gate.
    assert.throws(() => branchManagedChat(root, "sam", "deadbeef-0000", "Nope"), /^Error: Chat not found: deadbeef-0000$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const empty = mkdtempSync(join(tmpdir(), "sam-chats-branch-gate-empty-"));
  try {
    assert.equal(chatBranchBlocker(empty, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.ok((chatBranchBlocker(empty, 42) as string).startsWith("Unknown chat \"42\""), "a non-string value refuses plainly");
  } finally { rmSync(empty, { recursive: true, force: true }); }
});
