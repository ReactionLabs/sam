import test from "node:test";
import assert from "node:assert/strict";
import { DashboardSamClient } from "./telegram.js";

// The dashboard reply fields (2026-12-04, hourly run 02:04
// EST): postMessage graded its envelope and the reply
// container (2026-12-03 11:04) but nothing inside the reply,
// while the bridge keys verdicts on those fields - the
// returned text is trimmed and chunked by the caller (a
// content carried as a number or object resolved as that
// value and would crash reply.trim() on a raw TypeError),
// the dedup map keys on reply.id (an object id was silently
// used as the key), and the citation line keys on
// citation.available / sourceChatId / sourceMessageId /
// sourceTitle (an available carried as the string "false"
// appended the citation line for an unavailable citation, a
// numeric sourceTitle was coerced into it). Every field
// keyed on now dies on the standing named invalid-response
// error, no payload bytes; the legitimate shapes are pinned
// unmoved below.
const fetchBody = (body: string) => (async () => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
const post = (payload: unknown) => new DashboardSamClient("http://x", () => "tok", fetchBody(JSON.stringify(payload))).postMessage("c1", "hello");
const named = (e: unknown) => {
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof TypeError));
  assert.ok(!(e instanceof SyntaxError));
  assert.equal(e.message, "SAM dashboard returned an invalid response");
  return true;
};

test("telegram-reply-fields: a content carried as a number dies named instead of resolving a non-string reply", async () => {
  await assert.rejects(() => post({ reply: { content: 42 } }), named);
});

test("telegram-reply-fields: a content carried as an object dies named", async () => {
  await assert.rejects(() => post({ reply: { content: { x: 1 } } }), named);
});

test("telegram-reply-fields: an id carried as an object dies named instead of keying the dedup map on it", async () => {
  await assert.rejects(() => post({ reply: { content: "ok", id: { bad: 1 } } }), named);
});

test("telegram-reply-fields: an id carried as a number dies named", async () => {
  await assert.rejects(() => post({ reply: { content: "ok", id: 7 } }), named);
});

test("telegram-reply-fields: a citation that is not an object dies named", async () => {
  await assert.rejects(() => post({ reply: { content: "ok", citation: "history" } }), named);
});

test("telegram-reply-fields: a citation available carried as the string false dies named instead of appending the line", async () => {
  await assert.rejects(() => post({ reply: { content: "ok", citation: { available: "false", sourceChatId: "s", sourceMessageId: "m", sourceTitle: "T" } } }), named);
});

test("telegram-reply-fields: a citation sourceTitle carried as a number dies named instead of being coerced into the line", async () => {
  await assert.rejects(() => post({ reply: { content: "ok", citation: { available: true, sourceChatId: "s", sourceMessageId: "m", sourceTitle: 99 } } }), named);
});

test("telegram-reply-fields: a citation sourceChatId carried as a number dies named", async () => {
  await assert.rejects(() => post({ reply: { content: "ok", citation: { available: true, sourceChatId: 5, sourceMessageId: "m", sourceTitle: "T" } } }), named);
});

test("telegram-reply-fields: a citation sourceMessageId carried as a number dies named", async () => {
  await assert.rejects(() => post({ reply: { content: "ok", citation: { available: true, sourceChatId: "s", sourceMessageId: 6, sourceTitle: "T" } } }), named);
});

test("telegram-reply-fields: legitimate shapes resolve unmoved (plain reply, missing reply, full cited reply, null citation, unavailable citation)", async () => {
  assert.equal(await post({ reply: { content: "ok" } }), "ok");
  assert.equal(await post({ status: "consumed" }), "No response.");
  assert.equal(await post({ reply: { content: "ok", id: "m1", citation: { available: true, sourceChatId: "s", sourceMessageId: "m", sourceTitle: "T" } } }), "ok\n\nFound in chat history: T");
  assert.equal(await post({ reply: { content: "ok", citation: null } }), "ok");
  assert.equal(await post({ reply: { content: "ok", id: null, citation: { available: false } } }), "ok");
  assert.equal(await post({ reply: { content: null } }), "No response.");
});

test("telegram-reply-fields: the same reply id still dedups to silence on the second read", async () => {
  const client = new DashboardSamClient("http://x", () => "tok", fetchBody(JSON.stringify({ reply: { content: "ok", id: "m9" } })));
  assert.equal(await client.postMessage("c1", "hello"), "ok");
  assert.equal(await client.postMessage("c1", "hello again"), "");
});
