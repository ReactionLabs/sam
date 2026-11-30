import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { listActions, proposeAction } from "./actions.js";
import { actionsListChatBlocker, actionsView, findActionsForList } from "./cli-views.js";

// The read gate for the actions list --chat filter door:
// the sibling filter doors on this census (actions list
// --actor, activity --actor, episodes list, deliveries
// list, subagent list) resolve a GIVEN value through
// their registry's ONE source before reading, but
// `sam actions list --chat <id>` rode actionsView with
// a raw id, so an unknown or folded chat id read as a
// silent empty list with exit 0 - byte-identical to a
// registered chat that genuinely proposed nothing on
// the ONE gate. A folded typo (the upper-case form of
// a real id) therefore read as that chat having
// proposed nothing, ever, at the door the owner uses
// to audit what one conversation put up for approval
// (live proof 2026-11-30: --chat deadbeef-0000... and
// the upper-case form of live chat 447baf8d both
// printed [] exit 0 while exact chat 5d363679 read
// back its 4 cards). The door now resolves a GIVEN
// --chat FIRST through actionsListChatBlocker /
// findActionsForList, this door's names over
// chatActionsListBlocker in chats.ts (the chat
// registry ONE source the chats doors ride); no
// --chat still lists every action. The registry
// covers every chat a card can name: chats are never
// hard-deleted, only archived, and the registry reads
// includeArchived. listActions keeps its permissive
// contract for internal callers (chatView and
// turnActions name their chat by construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-actions-list-chat-gate-")); }

function chatRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function makeChat(root: string, title: string): string {
  const db = new ChatStore(root);
  try { return db.create(title).id; } finally { db.close(); }
}

test("actions list chat gate: an exact chat reads no blocker, and no chat lists every card", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    const otherId = makeChat(root, "secret other title");
    proposeAction(root, { actor: "sam", kind: "note", title: "Core card", detail: "d", chatId });
    proposeAction(root, { actor: "sam", kind: "note", title: "Other card", detail: "d", chatId: otherId });
    proposeAction(root, { actor: "sam", kind: "note", title: "Unbound card", detail: "d" });
    assert.equal(actionsListChatBlocker(root, chatId), null);
    assert.equal(findActionsForList(root).length, 3);
    assert.equal(actionsView(root).length, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list chat gate: an unknown chat refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    const blocker = actionsListChatBlocker(root, "deadbeef-0000-0000-0000-000000000000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000-0000-0000-000000000000\". Chats: " + chatRegistry(root));
    assert.ok(!(blocker as string).includes("secret plain title"));
    assert.throws(() => findActionsForList(root, { chat: "deadbeef-0000-0000-0000-000000000000" }), new Error(blocker as string));
    assert.equal(actionsListChatBlocker(root, chatId), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list chat gate: a folded chat id is refused with the one fold correction", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    makeChat(root, "secret other title");
    const folded = actionsListChatBlocker(root, chatId.toUpperCase());
    assert.equal(folded, "Unknown chat \"" + chatId.toUpperCase() + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    const unhyphenated = actionsListChatBlocker(root, chatId.replace(/-/g, ""));
    assert.equal(unhyphenated, "Unknown chat \"" + chatId.replace(/-/g, "") + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    assert.throws(() => findActionsForList(root, { chat: chatId.toUpperCase() }), new Error(folded as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list chat gate: an archived chat reads no blocker and its cards stay filterable", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    const mine = proposeAction(root, { actor: "sam", kind: "note", title: "Core card", detail: "d", chatId });
    const db = new ChatStore(root);
    try { db.archive(chatId, true); } finally { db.close(); }
    // Chats are never hard-deleted, only archived, and
    // the registry reads includeArchived - so a card
    // bound to an archived chat is never phantomed out
    // of the owner's audit by the gate.
    assert.equal(actionsListChatBlocker(root, chatId), null);
    const scoped = findActionsForList(root, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list chat gate: a chat's cards read back through the resolved door, scoped to that chat alone", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    const otherId = makeChat(root, "secret other title");
    proposeAction(root, { actor: "sam", kind: "note", title: "Other card", detail: "d", chatId: otherId });
    const mine = proposeAction(root, { actor: "sam", kind: "note", title: "Core card", detail: "d", chatId });
    proposeAction(root, { actor: "sam", kind: "note", title: "Unbound card", detail: "d" });
    const scoped = findActionsForList(root, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
    assert.equal(findActionsForList(root, { pending: true, chat: chatId }).length, 1);
    // A registered chat with no cards reads a true empty list.
    const emptyId = makeChat(root, "secret empty title");
    assert.deepEqual(findActionsForList(root, { chat: emptyId }), []);
    // The --actor gate still rides beside the --chat gate.
    assert.equal(findActionsForList(root, { chat: chatId, actor: "sam" }).length, 1);
    assert.throws(() => findActionsForList(root, { chat: chatId, actor: "nosuchprofile" }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list chat gate: a refused list creates no actions store and reads nothing", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    assert.throws(() => findActionsForList(root, { chat: chatId.toUpperCase() }));
    assert.equal(existsSync(join(root, ".sam", "actions.db")), false);
    assert.equal(existsSync(join(root, ".sam", "actions.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions list chat gate: listActions keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    proposeAction(root, { actor: "sam", kind: "note", title: "Core card", detail: "d", chatId });
    assert.equal(listActions(root).filter(a => a.chatId === chatId).length, 1);
    assert.deepEqual(listActions(root).filter(a => a.chatId === "deadbeef-0000-0000-0000-000000000000"), []);
    assert.deepEqual(listActions(root).filter(a => a.chatId === chatId.toUpperCase()), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
