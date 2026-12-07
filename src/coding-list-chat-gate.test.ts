import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { codingListChatBlocker, findCodingTasksForList, listCodingTasks, queueCodingTask } from "./coding.js";

// The read gate for the coding list --chat filter
// door: the sibling filter doors on this census
// (background list --chat, actions list --chat, and
// the chats doors themselves) resolve a GIVEN value
// through their registry's ONE source before reading,
// but `sam coding list --chat <id>` filtered
// listCodingTasks in the CLI door itself with a raw
// id, so an unknown or folded chat id read as a
// silent empty list with exit 0 - byte-identical to a
// registered chat that genuinely queued no coding
// work. A folded typo (the upper-case form of a real
// id) therefore read as that chat having queued
// nothing, ever, at the door the owner uses to audit
// what coding one conversation set running (live
// proof 2026-11-30: the live coding store holds 13
// tasks, 1 of them under live chat 447baf8d, and
// --chat deadbeef-0000... and the upper-case form of
// 447baf8d both printed [] exit 0). The door now
// resolves a GIVEN --chat FIRST through
// codingListChatBlocker / findCodingTasksForList,
// this door's names in coding.ts over
// chatCodingListBlocker in chats.ts (the chat
// registry ONE source the chats doors ride); no
// --chat still lists every task. The writer set is
// graded: every stored task's chatId was validated
// at queue time (queueCodingTask rides
// ChatStore.messages, which throws for an unknown
// chat; the sam_coding_task chat tool and the
// self-work bridge name their chat by construction),
// and chats are never hard-deleted, only archived,
// with the registry reading includeArchived.
// listCodingTasks keeps its permissive contract for
// internal callers (the drain, codingSummary, the
// push door's registry read, the self-work loop).

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "sam-coding-list-chat-gate-"));
  const sam = join(base, "home");
  const proj = join(base, "proj");
  mkdirSync(sam, { recursive: true });
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "proj", scripts: { build: "tsc -p .", test: "node --test" } }));
  setCodeRoot(sam, proj);
  return { base, sam };
}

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

test("coding list chat gate: an exact chat reads no blocker, and no chat lists every task", () => {
  const { base, sam } = fixture();
  try {
    const chatId = makeChat(sam, "secret plain title");
    const otherId = makeChat(sam, "secret other title");
    queueCodingTask(sam, { actor: "sam", chatId, spec: "core task spec" });
    queueCodingTask(sam, { actor: "sam", chatId: otherId, spec: "other task spec" });
    assert.equal(codingListChatBlocker(sam, chatId), null);
    assert.equal(findCodingTasksForList(sam).length, 2);
    assert.equal(findCodingTasksForList(sam, {}).length, 2);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding list chat gate: an unknown chat refuses through the registry's ONE source", () => {
  const { base, sam } = fixture();
  try {
    const chatId = makeChat(sam, "secret plain title");
    const blocker = codingListChatBlocker(sam, "deadbeef-0000-0000-0000-000000000000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000-0000-0000-000000000000\". Chats: " + chatRegistry(sam));
    assert.ok(!(blocker as string).includes("secret plain title"));
    assert.throws(() => findCodingTasksForList(sam, { chat: "deadbeef-0000-0000-0000-000000000000" }), new Error(blocker as string));
    assert.equal(codingListChatBlocker(sam, chatId), null);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding list chat gate: a folded chat id is refused with the one fold correction", () => {
  const { base, sam } = fixture();
  try {
    const chatId = makeChat(sam, "secret plain title");
    makeChat(sam, "secret other title");
    const folded = codingListChatBlocker(sam, chatId.toUpperCase());
    assert.equal(folded, "Unknown chat \"" + chatId.toUpperCase() + "\". Chats: " + chatRegistry(sam) + ". Did you mean \"" + chatId + "\"?");
    const unhyphenated = codingListChatBlocker(sam, chatId.replace(/-/g, ""));
    assert.equal(unhyphenated, "Unknown chat \"" + chatId.replace(/-/g, "") + "\". Chats: " + chatRegistry(sam) + ". Did you mean \"" + chatId + "\"?");
    assert.throws(() => findCodingTasksForList(sam, { chat: chatId.toUpperCase() }), new Error(folded as string));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding list chat gate: an archived chat reads no blocker and its tasks stay filterable", () => {
  const { base, sam } = fixture();
  try {
    const chatId = makeChat(sam, "secret plain title");
    const mine = queueCodingTask(sam, { actor: "sam", chatId, spec: "core task spec" });
    const db = new ChatStore(sam);
    try { db.archive(chatId, true); } finally { db.close(); }
    // Chats are never hard-deleted, only archived, and
    // the registry reads includeArchived - so a task
    // bound to an archived chat is never phantomed out
    // of the owner's audit by the gate.
    assert.equal(codingListChatBlocker(sam, chatId), null);
    const scoped = findCodingTasksForList(sam, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding list chat gate: a chat's tasks read back through the resolved door, scoped to that chat alone", () => {
  const { base, sam } = fixture();
  try {
    const chatId = makeChat(sam, "secret plain title");
    const otherId = makeChat(sam, "secret other title");
    queueCodingTask(sam, { actor: "sam", chatId: otherId, spec: "other task spec" });
    const mine = queueCodingTask(sam, { actor: "sam", chatId, spec: "core task spec" });
    const scoped = findCodingTasksForList(sam, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
    // A registered chat with no tasks reads a true empty list.
    const emptyId = makeChat(sam, "secret empty title");
    assert.deepEqual(findCodingTasksForList(sam, { chat: emptyId }), []);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding list chat gate: a refused list creates no coding store and reads nothing", () => {
  const { base, sam } = fixture();
  try {
    const chatId = makeChat(sam, "secret plain title");
    assert.throws(() => findCodingTasksForList(sam, { chat: chatId.toUpperCase() }));
    assert.equal(existsSync(join(sam, ".sam", "coding.db")), false);
    assert.equal(existsSync(join(sam, ".sam", "coding.json")), false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding list chat gate: listCodingTasks keeps its permissive contract for internal callers", () => {
  const { base, sam } = fixture();
  try {
    const chatId = makeChat(sam, "secret plain title");
    queueCodingTask(sam, { actor: "sam", chatId, spec: "core task spec" });
    assert.equal(listCodingTasks(sam).filter(t => t.chatId === chatId).length, 1);
    assert.deepEqual(listCodingTasks(sam).filter(t => t.chatId === "deadbeef-0000-0000-0000-000000000000"), []);
    assert.deepEqual(listCodingTasks(sam).filter(t => t.chatId === chatId.toUpperCase()), []);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
