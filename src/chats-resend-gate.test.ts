import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatResendBlocker, findChatForResend } from "./chats.js";
import { awaitChatQueue, enqueueChatMessage, findQueueItemForResend, listChatQueue, resendFailedMessage, resendItemBlocker, type QueueItem } from "./chat-queue.js";

// The two-registry gate for the chats resend door
// (refusal-class sweep, 2026-11-29): `sam chats resend
// <id> <item>` rode resendFailedMessage with both ids
// raw, and the seam conflates every miss into the one
// bare "Failed message not found" - its item lookup is
// by item id alone, and a row whose chat_id differs
// from the given chat reads exactly like a row that
// does not exist - so an unknown chat, an unknown
// item, an item from another chat, and a folded
// spelling of either all read identically, naming no
// registry and offering no fold correction, at the
// door that re-drives a failed message. The CLI door
// now resolves FIRST through chatResendBlocker /
// findChatForResend in chats.ts, this door's names
// over the chat registry's ONE source (the shared
// chatRegistryBlocker the show, read, resume, send,
// and reset doors ride, so the chats doors can never
// drift), then through resendItemBlocker /
// findQueueItemForResend in chat-queue.ts over the
// resolved chat's own queue items: an exact id in ANY
// state reads no blocker on either half (resolution
// only - "Only a failed message can be resent" stays
// the seam's own answer for a resolved non-failed
// item); anything else refuses before any item is
// re-queued, any drain is kicked, or any
// message-resent line is ledgered, with refusals
// describing chats only by id, profile, and state and
// queue items only by id and status (a chat's title,
// a message's content, and an item's content never
// enter a refusal), plus a fold correction on either
// half when exactly one matches. resendFailedMessage
// keeps its bare contract for internal callers (the
// dashboard Resend POST constructs both ids) - the
// seam stays as it is by design.

function installEnv(): () => void {
  const saved = { ...process.env };
  process.env.SAM_MODEL_PROVIDER = "minimax";
  process.env.SAM_MODEL = "MiniMax-M2.5";
  process.env.MINIMAX_API_KEY = "test-key";
  return () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  };
}

function ledgerKinds(root: string): string[] {
  const file = join(root, ".sam", "activity.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map(raw => (JSON.parse(raw) as { kind: string }).kind);
}

function chatRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

async function fresh(): Promise<{ root: string; chatId: string; item: QueueItem; otherChatId: string; otherItem: QueueItem }> {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-resend-gate-"));
  const db = new ChatStore(root);
  let chatId = "";
  let otherChatId = "";
  try {
    const chat = db.create("secret plain title", "second-shift");
    chatId = chat.id;
    db.add(chat.id, "user", "secret earlier content");
    const other = db.create("secret other title");
    otherChatId = other.id;
  } finally { db.close(); }
  enqueueChatMessage(root, { chatId, content: "secret failed ask", source: "dashboard" });
  enqueueChatMessage(root, { chatId: otherChatId, content: "secret other ask", source: "dashboard" });
  await awaitChatQueue(root, chatId, 60_000);
  await awaitChatQueue(root, otherChatId, 60_000);
  const item = listChatQueue(root, chatId).find(i => i.content === "secret failed ask")!;
  const otherItem = listChatQueue(root, otherChatId).find(i => i.content === "secret other ask")!;
  assert.equal(item.status, "failed", "the seeded item failed as expected");
  assert.equal(otherItem.status, "failed", "the other chat's seeded item failed as expected");
  return { root, chatId, item, otherChatId, otherItem };
}

test("chats resend gate: exact ids read no blocker and resolve on both halves, in any state", async () => {
  const restoreEnv = installEnv();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("bad request", { status: 400 });
  try {
    const { root, chatId, item, otherChatId } = await fresh();
    try {
      assert.equal(chatResendBlocker(root, chatId), null);
      assert.equal(findChatForResend(root, chatId).id, chatId);
      assert.equal(resendItemBlocker(root, chatId, item.id), null);
      assert.equal(findQueueItemForResend(root, chatId, item.id).id, item.id);
      // An archived chat still resolves on the chat half.
      const db = new ChatStore(root);
      try { db.archive(otherChatId, true); } finally { db.close(); }
      assert.equal(chatResendBlocker(root, otherChatId), null);
      assert.equal(findChatForResend(root, otherChatId).archived, 1);
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { globalThis.fetch = oldFetch; restoreEnv(); }
});

test("chats resend gate: an unknown chat refuses naming the chat registry, described by id, profile, and state only", async () => {
  const restoreEnv = installEnv();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("bad request", { status: 400 });
  try {
    const { root, item } = await fresh();
    try {
      const blocker = chatResendBlocker(root, "deadbeef-0000");
      assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(root));
      assert.throws(() => findChatForResend(root, "deadbeef-0000"), new Error(blocker as string));
      assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
      assert.ok(!(blocker as string).includes("secret earlier content"), "no message content enters a refusal");
      assert.ok(!(blocker as string).includes(item.id), "the chat refusal does not reach for the item half");
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { globalThis.fetch = oldFetch; restoreEnv(); }
});

test("chats resend gate: a folded chat id refuses with the fold correction", async () => {
  const restoreEnv = installEnv();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("bad request", { status: 400 });
  try {
    const { root, chatId } = await fresh();
    try {
      const upper = chatId.toUpperCase();
      const blocker = chatResendBlocker(root, upper);
      assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + chatRegistry(root) + ". Did you mean \"" + chatId + "\"?");
      const bare = chatId.replace(/-/g, "");
      assert.ok((chatResendBlocker(root, bare) as string).endsWith(". Did you mean \"" + chatId + "\"?"), "separator-folded id corrects too");
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { globalThis.fetch = oldFetch; restoreEnv(); }
});

test("chats resend gate: an unknown item refuses naming that chat's queue items, described by id and status only", async () => {
  const restoreEnv = installEnv();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("bad request", { status: 400 });
  try {
    const { root, chatId, item } = await fresh();
    try {
      const blocker = resendItemBlocker(root, chatId, "deadbeef-item");
      assert.equal(blocker, "Unknown queue item \"deadbeef-item\" for chat \"" + chatId + "\". Queue items for this chat: " + item.id + " (status \"failed\")");
      assert.throws(() => findQueueItemForResend(root, chatId, "deadbeef-item"), new Error(blocker as string));
      assert.ok(!(blocker as string).includes("secret failed ask"), "no item content enters a refusal");
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { globalThis.fetch = oldFetch; restoreEnv(); }
});

test("chats resend gate: a folded item id refuses with the fold correction, and another chat's item is not in this registry", async () => {
  const restoreEnv = installEnv();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("bad request", { status: 400 });
  try {
    const { root, chatId, item, otherItem } = await fresh();
    try {
      const upper = item.id.toUpperCase();
      const blocker = resendItemBlocker(root, chatId, upper);
      assert.ok((blocker as string).endsWith(". Did you mean \"" + item.id + "\"?"), "upper-case folded item corrects");
      const bare = item.id.replace(/-/g, "");
      assert.ok((resendItemBlocker(root, chatId, bare) as string).endsWith(". Did you mean \"" + item.id + "\"?"), "separator-folded item corrects too");
      // The other chat's real item, named exactly, still
      // refuses here: it is not in THIS chat's registry,
      // and the refusal names this chat's items only.
      const cross = resendItemBlocker(root, chatId, otherItem.id);
      const crossRegistry = (cross as string).split("Queue items for this chat: ")[1] ?? "";
      assert.ok(cross !== null && crossRegistry.includes(item.id) && !crossRegistry.includes(otherItem.id), "a cross-chat item refuses naming only this chat's items in the registry");
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { globalThis.fetch = oldFetch; restoreEnv(); }
});

test("chats resend gate: a refused resend changes nothing - the item stays failed and no message-resent line is ledgered", async () => {
  const restoreEnv = installEnv();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("bad request", { status: 400 });
  try {
    const { root, chatId, item } = await fresh();
    try {
      assert.notEqual(chatResendBlocker(root, chatId.toUpperCase()), null);
      assert.notEqual(resendItemBlocker(root, chatId, "deadbeef-item"), null);
      assert.notEqual(resendItemBlocker(root, chatId, item.id.toUpperCase()), null);
      assert.equal(listChatQueue(root, chatId).find(i => i.id === item.id)!.status, "failed", "a refusal re-queues nothing");
      assert.ok(!ledgerKinds(root).includes("message-resent"), "a refusal ledgers no message-resent line");
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { globalThis.fetch = oldFetch; restoreEnv(); }
});

test("chats resend gate: the resolved ids ride the seam, and a resolved non-failed item keeps the seam's own answer", async () => {
  const restoreEnv = installEnv();
  const oldFetch = globalThis.fetch;
  let healthy = false;
  globalThis.fetch = async () => healthy
    ? new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Here is the answer." } }] }), { headers: { "Content-Type": "application/json" } })
    : new Response("bad request", { status: 400 });
  try {
    const { root, chatId, item } = await fresh();
    try {
      const resolved = findChatForResend(root, chatId);
      const resolvedItem = findQueueItemForResend(root, resolved.id, item.id);
      healthy = true;
      const resent = resendFailedMessage(root, resolved.id, resolvedItem.id);
      assert.equal(resent.status, "queued", "the resolved resend re-queues the item, as the seam does");
      assert.equal(resent.id, item.id, "the SAME item is resent, never a copy");
      await awaitChatQueue(root, chatId, 60_000);
      const settled = listChatQueue(root, chatId).find(i => i.id === item.id)!;
      assert.notEqual(settled.status, "failed", "the resent item settled through a healthy turn");
      // Resolution only: the gate reads no blocker for the
      // settled item, and the seam's own refusal answers.
      assert.equal(resendItemBlocker(root, chatId, item.id), null);
      assert.throws(() => resendFailedMessage(root, chatId, item.id), /Only a failed message can be resent/);
      assert.equal(ledgerKinds(root).filter(k => k === "message-resent").length, 1, "exactly one resend was ledgered, for the resolved act");
    } finally { rmSync(root, { recursive: true, force: true }); }
  } finally { globalThis.fetch = oldFetch; restoreEnv(); }
});

test("chats resend gate: resendFailedMessage keeps its bare contract for internal callers, and empty registries refuse plainly", async () => {
  const restoreEnv = installEnv();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("bad request", { status: 400 });
  try {
    const { root, chatId } = await fresh();
    try {
      // The dashboard Resend POST rides the seam with ids
      // it constructs from the selected chat and bubble;
      // the seam's bare shape is unchanged by the door's
      // gates.
      assert.throws(() => resendFailedMessage(root, "deadbeef-0000", "deadbeef-item"), /Failed message not found/);
      assert.throws(() => resendFailedMessage(root, chatId, "deadbeef-item"), /Failed message not found/);
    } finally { rmSync(root, { recursive: true, force: true }); }
    const empty = mkdtempSync(join(tmpdir(), "sam-chats-resend-gate-empty-"));
    try {
      const db = new ChatStore(empty);
      let loneId = "";
      try { loneId = db.create("lone").id; } finally { db.close(); }
      assert.equal(resendItemBlocker(empty, loneId, "deadbeef-item"), "Unknown queue item \"deadbeef-item\" for chat \"" + loneId + "\". Queue items for this chat: none");
      assert.ok((resendItemBlocker(empty, loneId, 42) as string).startsWith("Unknown queue item \"42\""), "a non-string item value refuses plainly");
      assert.equal(chatResendBlocker(empty, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: " + chatRegistry(empty));
    } finally { rmSync(empty, { recursive: true, force: true }); }
  } finally { globalThis.fetch = oldFetch; restoreEnv(); }
});
