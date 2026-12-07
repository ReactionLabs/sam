import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { backgroundListChatBlocker, findBackgroundTasksForList, listBackgroundTasks, queueBackgroundTask } from "./background.js";

// The read gate for the background list --chat filter
// door: the sibling filter doors on this census
// (actions list --chat, and the chats doors themselves)
// resolve a GIVEN value through their registry's ONE
// source before reading, but `sam background list
// --chat <id>` filtered listBackgroundTasks in the CLI
// door itself with a raw id, so an unknown or folded
// chat id read as a silent empty list with exit 0 -
// byte-identical to a registered chat that genuinely
// handed off nothing. A folded typo (the upper-case
// form of a real id) therefore read as that chat
// having handed off nothing, ever, at the door the
// owner uses to audit what work one conversation
// handed to the legs (live proof 2026-11-30: the live
// background store holds no tasks at all, and --chat
// deadbeef-0000..., the upper-case form of live chat
// 447baf8d, and that exact chat all printed [] exit
// 0). The door now resolves a GIVEN --chat FIRST
// through backgroundListChatBlocker /
// findBackgroundTasksForList, this door's names in
// background.ts over chatBackgroundListBlocker in
// chats.ts (the chat registry ONE source the chats
// doors ride); no --chat still lists every task. The
// writer set is graded: every stored task's chatId
// was validated at queue time (queueBackgroundTask
// rides ChatStore.messages, which throws for an
// unknown chat; the sam_handoff_task chat tool names
// its chat by construction), and chats are never
// hard-deleted, only archived, with the registry
// reading includeArchived. listBackgroundTasks keeps
// its permissive contract for internal callers
// (dashboard status, the morning brief, the drain).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-background-list-chat-gate-")); }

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

test("background list chat gate: an exact chat reads no blocker, and no chat lists every task", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    const otherId = makeChat(root, "secret other title");
    queueBackgroundTask(root, { actor: "sam", chatId, prompt: "core task prompt" });
    queueBackgroundTask(root, { actor: "sam", chatId: otherId, prompt: "other task prompt" });
    assert.equal(backgroundListChatBlocker(root, chatId), null);
    assert.equal(findBackgroundTasksForList(root).length, 2);
    assert.equal(findBackgroundTasksForList(root, {}).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background list chat gate: an unknown chat refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    const blocker = backgroundListChatBlocker(root, "deadbeef-0000-0000-0000-000000000000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000-0000-0000-000000000000\". Chats: " + chatRegistry(root));
    assert.ok(!(blocker as string).includes("secret plain title"));
    assert.throws(() => findBackgroundTasksForList(root, { chat: "deadbeef-0000-0000-0000-000000000000" }), new Error(blocker as string));
    assert.equal(backgroundListChatBlocker(root, chatId), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background list chat gate: a folded chat id is refused with the one fold correction", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    makeChat(root, "secret other title");
    const folded = backgroundListChatBlocker(root, chatId.toUpperCase());
    assert.equal(folded, "Unknown chat \"" + chatId.toUpperCase() + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    const unhyphenated = backgroundListChatBlocker(root, chatId.replace(/-/g, ""));
    assert.equal(unhyphenated, "Unknown chat \"" + chatId.replace(/-/g, "") + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
    assert.throws(() => findBackgroundTasksForList(root, { chat: chatId.toUpperCase() }), new Error(folded as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background list chat gate: an archived chat reads no blocker and its tasks stay filterable", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    const mine = queueBackgroundTask(root, { actor: "sam", chatId, prompt: "core task prompt" });
    const db = new ChatStore(root);
    try { db.archive(chatId, true); } finally { db.close(); }
    // Chats are never hard-deleted, only archived, and
    // the registry reads includeArchived - so a task
    // bound to an archived chat is never phantomed out
    // of the owner's audit by the gate.
    assert.equal(backgroundListChatBlocker(root, chatId), null);
    const scoped = findBackgroundTasksForList(root, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background list chat gate: a chat's tasks read back through the resolved door, scoped to that chat alone", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    const otherId = makeChat(root, "secret other title");
    queueBackgroundTask(root, { actor: "sam", chatId: otherId, prompt: "other task prompt" });
    const mine = queueBackgroundTask(root, { actor: "sam", chatId, prompt: "core task prompt" });
    const scoped = findBackgroundTasksForList(root, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
    // A registered chat with no tasks reads a true empty list.
    const emptyId = makeChat(root, "secret empty title");
    assert.deepEqual(findBackgroundTasksForList(root, { chat: emptyId }), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background list chat gate: a refused list creates no background store and reads nothing", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    assert.throws(() => findBackgroundTasksForList(root, { chat: chatId.toUpperCase() }));
    assert.equal(existsSync(join(root, ".sam", "background.db")), false);
    assert.equal(existsSync(join(root, ".sam", "background.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background list chat gate: listBackgroundTasks keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    const chatId = makeChat(root, "secret plain title");
    queueBackgroundTask(root, { actor: "sam", chatId, prompt: "core task prompt" });
    assert.equal(listBackgroundTasks(root).filter(t => t.chatId === chatId).length, 1);
    assert.deepEqual(listBackgroundTasks(root).filter(t => t.chatId === "deadbeef-0000-0000-0000-000000000000"), []);
    assert.deepEqual(listBackgroundTasks(root).filter(t => t.chatId === chatId.toUpperCase()), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
