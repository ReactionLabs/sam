import test from "node:test";
import assert from "node:assert/strict";
import { TelegramApi } from "./telegram.js";

// The Telegram envelope's ok flag (2026-12-04, hourly run
// 06:04 EST): the 2026-12-03 11:04 grading covered the
// parse, the plain-object shape, and result presence, and
// the 2026-12-04 01:04 grading covered the update entries'
// fields, but the success verdict itself was read by
// truthiness alone - an ok carried as the string "false"
// resolved getUpdates as an honest empty poll and
// sendMessage as a delivered send, and a numeric or object
// ok resolved both doors as success. A present, non-null
// ok must now be a boolean under the standing named error
// (no payload bytes); a boolean false, and an absent or
// null ok, keep the standing "Telegram API error" line,
// and boolean-true shapes resolve exactly as before.
const fetchBody = (body: string) => (async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
const named = (message: string) => (e: unknown) => {
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof TypeError));
  assert.ok(!(e instanceof SyntaxError));
  assert.equal(e.message, message);
  return true;
};
const invalid = named("Telegram returned an invalid response");
const apiError = named("Telegram API error");
const api = (payload: unknown) => new TelegramApi("tok", fetchBody(JSON.stringify(payload)));

test("telegram-ok-field: an ok carried as the string false dies named instead of resolving an empty poll", async () => {
  await assert.rejects(() => api({ ok: "false", result: [] }).getUpdates(0, 1), invalid);
});

test("telegram-ok-field: an ok carried as the string false dies named instead of resolving a send as delivered", async () => {
  await assert.rejects(() => api({ ok: "false", result: { message_id: 3 } }).sendMessage(1, "hi"), invalid);
});

test("telegram-ok-field: an ok carried as the string true dies named - a string is not the boolean verdict", async () => {
  await assert.rejects(() => api({ ok: "true", result: [] }).getUpdates(0, 1), invalid);
});

test("telegram-ok-field: an ok carried as a number dies named on both doors", async () => {
  await assert.rejects(() => api({ ok: 1, result: [] }).getUpdates(0, 1), invalid);
  await assert.rejects(() => api({ ok: 0, result: { message_id: 3 } }).sendMessage(1, "hi"), invalid);
});

test("telegram-ok-field: an ok carried as an object or an array dies named", async () => {
  await assert.rejects(() => api({ ok: { yes: 1 }, result: { message_id: 3 } }).sendMessage(1, "hi"), invalid);
  await assert.rejects(() => api({ ok: [true], result: [] }).getUpdates(0, 1), invalid);
});

test("telegram-ok-field: a genuine boolean false keeps the standing Telegram API error, no payload bytes", async () => {
  await assert.rejects(() => api({ ok: false, description: "bad marker-611" }).getUpdates(0, 1), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.equal(e.message, "Telegram API error");
    assert.ok(!e.message.includes("marker-611"));
    return true;
  });
});

test("telegram-ok-field: an absent ok keeps the standing Telegram API error", async () => {
  await assert.rejects(() => api({ result: [] }).getUpdates(0, 1), apiError);
});

test("telegram-ok-field: a null ok keeps the standing Telegram API error", async () => {
  await assert.rejects(() => api({ ok: null, result: [] }).getUpdates(0, 1), apiError);
});

test("telegram-ok-field: legitimate boolean-true shapes resolve unmoved (empty poll, updates, message-object send)", async () => {
  assert.deepEqual(await api({ ok: true, result: [] }).getUpdates(0, 1), []);
  assert.deepEqual(await api({ ok: true, result: [{ update_id: 7 }] }).getUpdates(0, 1), [{ update_id: 7 }]);
  await api({ ok: true, result: { message_id: 3 } }).sendMessage(1, "hi");
});
