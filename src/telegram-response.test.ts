import test from "node:test";
import assert from "node:assert/strict";
import { TelegramApi, DashboardSamClient } from "./telegram.js";

// The telegram and dashboard-client readers' failure shapes
// (2026-12-03, hourly run 11:04 EST): both readers called
// response.json() unguarded and graded nothing it parsed, so a
// non-JSON body threw a raw SyntaxError echoing the body bytes, an
// ok:true Telegram body with a non-array result resolved getUpdates
// as an honest empty poll, an ok:true body with no result resolved
// sendMessage as sent, a JSON null dashboard body threw a raw
// TypeError, a JSON array body and a bare-string reply each resolved
// "No response.", and a create with no id resolved ensureChat as a
// phantom undefined chat id. The misshapen class now dies on the
// named invalid-response / not-valid-JSON errors, carrying no body
// bytes; the legitimate shapes are pinned unmoved below.
const fetchBody = (body: string) => (async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
const named = (message: string) => (e: unknown) => {
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof TypeError));
  assert.ok(!(e instanceof SyntaxError));
  assert.equal(e.message, message);
  return true;
};

test("telegram-response: a non-JSON Telegram body dies on the named not-valid-JSON error, no body bytes", async () => {
  const api = new TelegramApi("tok", fetchBody("<html>gateway marker-411</html>"));
  await assert.rejects(() => api.getUpdates(0, 1), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.ok(!(e instanceof SyntaxError));
    assert.equal(e.message, "Telegram returned a response that was not valid JSON");
    assert.ok(!e.message.includes("marker-411"));
    return true;
  });
});

test("telegram-response: a JSON null Telegram body dies named, not on the standing API error or a raw TypeError", async () => {
  const api = new TelegramApi("tok", fetchBody("null"));
  await assert.rejects(() => api.getUpdates(0, 1), named("Telegram returned an invalid response"));
});

test("telegram-response: an ok body whose result is not an array dies named instead of resolving an empty poll", async () => {
  const api = new TelegramApi("tok", fetchBody(JSON.stringify({ ok: true, result: { x: 1 } })));
  await assert.rejects(() => api.getUpdates(0, 1), named("Telegram returned an invalid response"));
});

test("telegram-response: an ok body with a null update entry dies named", async () => {
  const api = new TelegramApi("tok", fetchBody(JSON.stringify({ ok: true, result: [null] })));
  await assert.rejects(() => api.getUpdates(0, 1), named("Telegram returned an invalid response"));
});

test("telegram-response: an ok body with no result dies named instead of resolving sendMessage as sent", async () => {
  const api = new TelegramApi("tok", fetchBody(JSON.stringify({ ok: true })));
  await assert.rejects(() => api.sendMessage(1, "hi"), named("Telegram returned an invalid response"));
});

test("telegram-response: a genuine ok:false payload keeps the standing Telegram API error", async () => {
  const api = new TelegramApi("tok", fetchBody(JSON.stringify({ ok: false, description: "bad marker-412" })));
  await assert.rejects(() => api.getUpdates(0, 1), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.equal(e.message, "Telegram API error");
    assert.ok(!e.message.includes("marker-412"));
    return true;
  });
});

test("telegram-response: legitimate Telegram shapes resolve unmoved (empty poll, updates, message-object send)", async () => {
  assert.deepEqual(await new TelegramApi("tok", fetchBody(JSON.stringify({ ok: true, result: [] }))).getUpdates(0, 1), []);
  assert.deepEqual(await new TelegramApi("tok", fetchBody(JSON.stringify({ ok: true, result: [{ update_id: 7 }] }))).getUpdates(0, 1), [{ update_id: 7 }]);
  await new TelegramApi("tok", fetchBody(JSON.stringify({ ok: true, result: { message_id: 3 } }))).sendMessage(1, "hi");
});

test("telegram-response: a non-JSON dashboard body dies on the named not-valid-JSON error, no body bytes", async () => {
  const client = new DashboardSamClient("http://x", () => "tok", fetchBody("<html>gateway marker-413</html>"));
  await assert.rejects(() => client.postMessage("c1", "hello"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.ok(!(e instanceof SyntaxError));
    assert.equal(e.message, "SAM dashboard returned a response that was not valid JSON");
    assert.ok(!e.message.includes("marker-413"));
    return true;
  });
});

test("telegram-response: a JSON null dashboard body dies named, not a raw TypeError", async () => {
  const client = new DashboardSamClient("http://x", () => "tok", fetchBody("null"));
  await assert.rejects(() => client.postMessage("c1", "hello"), named("SAM dashboard returned an invalid response"));
});

test("telegram-response: a JSON array dashboard body dies named instead of resolving No response", async () => {
  const client = new DashboardSamClient("http://x", () => "tok", fetchBody("[]"));
  await assert.rejects(() => client.postMessage("c1", "hello"), named("SAM dashboard returned an invalid response"));
});

test("telegram-response: a bare-string reply dies named instead of resolving No response", async () => {
  const client = new DashboardSamClient("http://x", () => "tok", fetchBody(JSON.stringify({ reply: "plain text reply" })));
  await assert.rejects(() => client.postMessage("c1", "hello"), named("SAM dashboard returned an invalid response"));
});

test("telegram-response: a create with no id dies named instead of resolving a phantom chat id", async () => {
  const fetchFn = (async (url: unknown) => new Response(JSON.stringify(String(url).includes("/api/status/") ? { chats: [] } : { title: "t" }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  const client = new DashboardSamClient("http://x", () => "tok", fetchFn);
  await assert.rejects(() => client.ensureChat("T", "sam"), named("SAM dashboard returned an invalid response"));
});

test("telegram-response: legitimate dashboard shapes resolve unmoved (reply object, missing reply, created id, status reuse)", async () => {
  assert.equal(await new DashboardSamClient("http://x", () => "tok", fetchBody(JSON.stringify({ reply: { content: "ok" } }))).postMessage("c1", "hello"), "ok");
  assert.equal(await new DashboardSamClient("http://x", () => "tok", fetchBody(JSON.stringify({ status: "consumed" }))).postMessage("c1", "hello"), "No response.");
  const fetchFn = (async (url: unknown) => new Response(JSON.stringify(String(url).includes("/api/status/") ? { chats: [{ id: "chat-9", title: "T", agent_name: null }] } : { id: "chat-new" }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  assert.equal(await new DashboardSamClient("http://x", () => "tok", fetchFn).ensureChat("T", "sam"), "chat-9");
});
