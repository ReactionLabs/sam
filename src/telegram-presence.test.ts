import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addChannel } from "./channels.js";
import { handleTelegramUpdate, loadBridgeState, createTelegramPresence, TelegramApi, TELEGRAM_ACK_REACTION, type SamClient } from "./telegram.js";
import { readActivity } from "./activity.js";

// Telegram presence (2026-12-10, Dip's request): a message
// to Sam on his own 1:1 line is acknowledged the moment it
// lands (a reaction on the message) and the typing
// indicator runs for exactly the length of the turn. The
// shapes pinned here: presence fires for the owner in a
// private chat and nowhere else (a stranger is never
// handled; a group context is handled but gets no
// presence), the typing refresh stops when the turn ends
// so the indicator can never stick, and a dead presence
// call is a ledgered cosmetic failure that leaves the
// turn's outcome byte-identical.

type ReactionCall = { chatId: number; messageId: number; emoji: string };
type ActionCall = { chatId: number; action: string };

function fakeApi(opts: { failReaction?: boolean; failAction?: boolean } = {}) {
 const reactions: ReactionCall[] = [];
 const actions: ActionCall[] = [];
 const api = {
  setMessageReaction: async (chatId: number, messageId: number, emoji: string) => {
   if (opts.failReaction) throw new Error("Telegram API error");
   reactions.push({ chatId, messageId, emoji });
  },
  sendChatAction: async (chatId: number, action: string) => {
   if (opts.failAction) throw new Error("Telegram API error");
   actions.push({ chatId, action });
  },
 };
 return { api: api as unknown as TelegramApi, reactions, actions };
}

const waitFor = async (cond: () => boolean, ms = 5000) => {
 const deadline = Date.now() + ms;
 while (!cond() && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
};

test("presence: the owner's 1:1 message gets exactly one reaction, typing for the turn, then the reply", async () => {
 const root = mkdtempSync(join(tmpdir(), "sam-tg-presence-"));
 try {
  const channel = addChannel(root, "telegram", "Dip Telegram", "trading", "SAM_CHANNEL_TG_MAIN", [111]);
  const { api, reactions, actions } = fakeApi();
  const presence = createTelegramPresence(api, { root, channel, refreshMs: 15 });
  const events: string[] = [];
  const baseReact = presence.react.bind(presence);
  presence.react = async (chatId, messageId) => { events.push("react"); return baseReact(chatId, messageId); };
  let releaseTurn: (reply: string) => void = () => {};
  let turnStarted = false;
  const sam: SamClient = {
   ensureChat: async () => "sam-chat-1",
   postMessage: () => { turnStarted = true; return new Promise<string>(r => { releaseTurn = r; }); },
  };
  const sent: Array<{ chat: number; text: string }> = [];
  const state = loadBridgeState(root);
  const deps = { channel, sam, send: async (chat: number, text: string) => { events.push("send"); sent.push({ chat, text }); }, state, root, presence };
  // The owner's private chat: the chat id IS the sender id.
  const handling = handleTelegramUpdate(deps, { update_id: 1, message: { message_id: 42, chat: { id: 111 }, from: { id: 111 }, text: "stack health?" } });
  await waitFor(() => turnStarted);
  assert.equal(turnStarted, true);
  // Exactly one reaction, on Dip's message, with the ack
  // emoji, and it landed before the reply went out.
  assert.deepEqual(reactions, [{ chatId: 111, messageId: 42, emoji: TELEGRAM_ACK_REACTION }]);
  assert.equal(events[0], "react");
  // Typing started with the turn and keeps refreshing while
  // Sam is still working: the initial beat plus refreshes.
  await waitFor(() => actions.length >= 3);
  assert.ok(actions.length >= 3, "typing refreshed while the turn ran, got " + actions.length);
  assert.ok(actions.every(a => a.chatId === 111 && a.action === "typing"));
  // The reply sends; typing stops with the turn and never
  // beats again, so the indicator clears instead of sticking.
  releaseTurn("Reply to: stack health?");
  await handling;
  assert.deepEqual(sent, [{ chat: 111, text: "Reply to: stack health?" }]);
  const stoppedAt = actions.length;
  await new Promise(r => setTimeout(r, 60));
  assert.equal(actions.length, stoppedAt);
  assert.deepEqual(reactions.length, 1);
 } finally { rmSync(root, { recursive: true, force: true }); }
});

test("presence: strangers and group contexts get no reaction and no typing", async () => {
 const root = mkdtempSync(join(tmpdir(), "sam-tg-presence-scope-"));
 try {
  const channel = addChannel(root, "telegram", "Dip Telegram", "trading", "SAM_CHANNEL_TG_MAIN", [111]);
  const { api, reactions, actions } = fakeApi();
  const presence = createTelegramPresence(api, { root, channel, refreshMs: 15 });
  const sam: SamClient = { ensureChat: async () => "sam-chat-1", postMessage: async (_id, content) => "Reply to: " + content };
  const sent: Array<{ chat: number; text: string }> = [];
  const state = loadBridgeState(root);
  const deps = { channel, sam, send: async (chat: number, text: string) => { sent.push({ chat, text }); }, state, root, presence };
  // A stranger is never handled at all: no reply, no presence.
  await handleTelegramUpdate(deps, { update_id: 1, message: { message_id: 7, chat: { id: 999 }, from: { id: 999 }, text: "hello" } });
  assert.equal(sent.length, 0);
  // The owner writing from a group context is handled and
  // answered, but presence is a 1:1 behavior: no reaction,
  // no typing there.
  await handleTelegramUpdate(deps, { update_id: 2, message: { message_id: 8, chat: { id: -100555 }, from: { id: 111 }, text: "group question" } });
  assert.deepEqual(sent, [{ chat: -100555, text: "Reply to: group question" }]);
  assert.deepEqual(reactions, []);
  assert.deepEqual(actions, []);
  // A 1:1 owner message carrying no message_id cannot be
  // reacted to (nothing to target): the turn still runs,
  // typing still shows, the reply still goes out.
  await handleTelegramUpdate(deps, { update_id: 3, message: { chat: { id: 111 }, from: { id: 111 }, text: "no id on this one" } });
  assert.deepEqual(reactions, []);
  assert.ok(actions.length >= 1);
  assert.equal(sent.length, 2);
 } finally { rmSync(root, { recursive: true, force: true }); }
});

test("presence: dead reaction and typing calls ledger once each and leave the turn untouched", async () => {
 const root = mkdtempSync(join(tmpdir(), "sam-tg-presence-fail-"));
 try {
  const channel = addChannel(root, "telegram", "Dip Telegram", "trading", "SAM_CHANNEL_TG_MAIN", [111]);
  const { api } = fakeApi({ failReaction: true, failAction: true });
  const presence = createTelegramPresence(api, { root, channel, refreshMs: 10 });
  let releaseTurn: (reply: string) => void = () => {};
  let turnStarted = false;
  const sam: SamClient = {
   ensureChat: async () => "sam-chat-1",
   postMessage: () => { turnStarted = true; return new Promise<string>(r => { releaseTurn = r; }); },
  };
  const sent: Array<{ chat: number; text: string }> = [];
  const state = loadBridgeState(root);
  const deps = { channel, sam, send: async (chat: number, text: string) => { sent.push({ chat, text }); }, state, root, presence };
  const handling = handleTelegramUpdate(deps, { update_id: 1, message: { message_id: 42, chat: { id: 111 }, from: { id: 111 }, text: "stack health?" } });
  await waitFor(() => turnStarted);
  // Let several typing beats fail against the dead path:
  // the class coalesces to one ledger line per turn, the
  // bridge-poll discipline, never one line per beat.
  await new Promise(r => setTimeout(r, 55));
  releaseTurn("Reply to: stack health?");
  await handling;
  assert.deepEqual(sent, [{ chat: 111, text: "Reply to: stack health?" }]);
  const lines = readActivity(root, 50);
  assert.equal(lines.filter(l => l.kind === "telegram-reaction-failed").length, 1);
  assert.equal(lines.filter(l => l.kind === "telegram-typing-failed").length, 1);
  assert.equal(lines.filter(l => l.kind === "bridge-failed").length, 0);
 } finally { rmSync(root, { recursive: true, force: true }); }
});

test("presence api calls post Telegram's own shapes and grade a non-true result", async () => {
 const calls: Array<{ url: string; body: unknown }> = [];
 const fetchOk = async (url: string, init: { body?: unknown }) => {
  calls.push({ url, body: JSON.parse(String(init.body)) });
  return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
 };
 const api = new TelegramApi("TESTTOKEN", fetchOk as unknown as typeof fetch);
 await api.setMessageReaction(111, 42, TELEGRAM_ACK_REACTION);
 await api.sendChatAction(111, "typing");
 assert.match(calls[0].url, /\/setMessageReaction$/);
 assert.deepEqual(calls[0].body, { chat_id: 111, message_id: 42, reaction: [{ type: "emoji", emoji: TELEGRAM_ACK_REACTION }] });
 assert.match(calls[1].url, /\/sendChatAction$/);
 assert.deepEqual(calls[1].body, { chat_id: 111, action: "typing" });
 // A result Telegram did not boolean-mark true is not a
 // delivered presence call, the webhook grading precedent.
 const fetchBad = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: "true" }) });
 const badApi = new TelegramApi("TESTTOKEN", fetchBad as unknown as typeof fetch);
 await assert.rejects(() => badApi.setMessageReaction(111, 42, TELEGRAM_ACK_REACTION), /invalid response/);
 await assert.rejects(() => badApi.sendChatAction(111, "typing"), /invalid response/);
});
