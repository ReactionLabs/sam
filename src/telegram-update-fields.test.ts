import test from "node:test";
import assert from "node:assert/strict";
import { TelegramApi } from "./telegram.js";

// The Telegram update entry fields (2026-12-04, hourly run
// 01:04 EST): getUpdates graded its envelope (ok flag, result
// presence, array shape, plain-object entries, 2026-12-03
// 11:04) but nothing inside an entry, while the bridge keys
// verdicts on those fields - the offset advances by
// update_id + 1 (a string "7" advanced it to "71" by
// concatenation and skipped updates 8-70, a missing one
// poisoned it to NaN, a fractional one set 8.9), the owner
// check compares from.id against the numeric ownerIds (a
// string "111" read the owner as a stranger), and the chat
// map and replies key on chat.id (a string id keyed both).
// Every field the bridge keys on now dies on the standing
// named invalid-response error, no payload bytes; the
// legitimate shapes are pinned unmoved below.
const fetchBody = (body: string) => (async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
const poll = (result: unknown) => new TelegramApi("tok", fetchBody(JSON.stringify({ ok: true, result }))).getUpdates(0, 1);
const named = (e: unknown) => {
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof TypeError));
  assert.ok(!(e instanceof SyntaxError));
  assert.equal(e.message, "Telegram returned an invalid response");
  return true;
};

test("telegram-update-fields: an update_id carried as a string dies named instead of advancing the offset by concatenation", async () => {
  await assert.rejects(() => poll([{ update_id: "7" }]), named);
});

test("telegram-update-fields: a missing update_id dies named instead of poisoning the offset to NaN", async () => {
  await assert.rejects(() => poll([{ message: { chat: { id: 5 }, text: "hi" } }]), named);
});

test("telegram-update-fields: a fractional update_id dies named", async () => {
  await assert.rejects(() => poll([{ update_id: 7.9 }]), named);
});

test("telegram-update-fields: a negative update_id dies named", async () => {
  await assert.rejects(() => poll([{ update_id: -1 }]), named);
});

test("telegram-update-fields: a from.id carried as a string dies named instead of reading the owner as a stranger", async () => {
  await assert.rejects(() => poll([{ update_id: 9, message: { chat: { id: 555 }, from: { id: "111" }, text: "hi" } }]), named);
});

test("telegram-update-fields: a chat.id carried as a string dies named instead of keying the chat map on it", async () => {
  await assert.rejects(() => poll([{ update_id: 10, message: { chat: { id: "555" }, from: { id: 111 }, text: "hi" } }]), named);
});

test("telegram-update-fields: a message that is not an object dies named", async () => {
  await assert.rejects(() => poll([{ update_id: 11, message: "hello" }]), named);
});

test("telegram-update-fields: a message with no chat dies named", async () => {
  await assert.rejects(() => poll([{ update_id: 12, message: { from: { id: 111 }, text: "hi" } }]), named);
});

test("telegram-update-fields: a from that is not an object dies named", async () => {
  await assert.rejects(() => poll([{ update_id: 13, message: { chat: { id: 555 }, from: 111, text: "hi" } }]), named);
});

test("telegram-update-fields: a username carried as a number dies named", async () => {
  await assert.rejects(() => poll([{ update_id: 14, message: { chat: { id: 555 }, from: { id: 111, username: 42 }, text: "hi" } }]), named);
});

test("telegram-update-fields: a text carried as a number dies named", async () => {
  await assert.rejects(() => poll([{ update_id: 15, message: { chat: { id: 555 }, from: { id: 111 }, text: 42 } }]), named);
});

test("telegram-update-fields: one misshapen entry poisons the whole poll, never a partial fold", async () => {
  await assert.rejects(() => poll([{ update_id: 16 }, { update_id: "17" }]), named);
});

test("telegram-update-fields: legitimate shapes resolve unmoved (empty poll, full owner update, message-less update, negative group chat, no from)", async () => {
  assert.deepEqual(await poll([]), []);
  const full = { update_id: 20, message: { chat: { id: 555 }, from: { id: 111, username: "dip", first_name: "Dip" }, text: "stack health?" } };
  assert.deepEqual(await poll([full]), [full]);
  assert.deepEqual(await poll([{ update_id: 21 }]), [{ update_id: 21 }]);
  const group = { update_id: 22, message: { chat: { id: -1001234567890 }, from: { id: 111 }, text: "hi" } };
  assert.deepEqual(await poll([group]), [group]);
  const noFrom = { update_id: 23, message: { chat: { id: 555 }, text: "hi" } };
  assert.deepEqual(await poll([noFrom]), [noFrom]);
  const nullFrom = { update_id: 24, message: { chat: { id: 555 }, from: null, text: null } };
  assert.deepEqual(await poll([nullFrom]), [nullFrom]);
});
