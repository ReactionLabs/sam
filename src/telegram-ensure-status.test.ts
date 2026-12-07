import test from "node:test";
import assert from "node:assert/strict";
import { DashboardSamClient } from "./telegram.js";

// The dashboard-client status-reuse failure shapes
// (2026-12-03, hourly run 13:04 EST): ensureChat's reuse read
// rode an Array.isArray guard behind a catch-all, so a
// non-JSON, null, or array status body, a non-array chats
// field, and a status with no chats field all folded to an
// empty list and resolved by creating a duplicate chat - a
// misshapen status read as "no existing chat", the pile-up
// ensureChat exists to prevent - and a matching entry whose
// id was missing, numeric, or empty resolved that phantom
// value as the chat id. An OK status now grades under the
// client's standing named errors with no create attempted;
// the fallthrough to create remains for availability only
// (the fetch throws, or the status answers not-OK), pinned
// unmoved below beside the legitimate reuse and create
// shapes.
const INVALID = "SAM dashboard returned an invalid response";
const NOT_JSON = "SAM dashboard returned a response that was not valid JSON";
const named = (message: string) => (e: unknown) => {
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof TypeError));
  assert.ok(!(e instanceof SyntaxError));
  assert.equal(e.message, message);
  return true;
};
function stub(statusBody: string, statusCode = 200) {
  let creates = 0;
  const fetchFn = (async (url: unknown) => {
    if (String(url).includes("/api/status/")) return new Response(statusBody, { status: statusCode, headers: { "Content-Type": "application/json" } });
    creates++;
    return new Response(JSON.stringify({ id: "chat-new" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { client: new DashboardSamClient("http://x", () => "tok", fetchFn), creates: () => creates };
}

test("telegram-ensure-status: a non-JSON status body dies on the named not-valid-JSON error, no body bytes, no create", async () => {
  const { client, creates } = stub("<html>gateway marker-501</html>");
  await assert.rejects(() => client.ensureChat("T", "sam"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.ok(!(e instanceof SyntaxError));
    assert.equal(e.message, NOT_JSON);
    assert.ok(!e.message.includes("marker-501"));
    return true;
  });
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: a JSON null status body dies named instead of creating a duplicate", async () => {
  const { client, creates } = stub("null");
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: a JSON array status body dies named instead of creating a duplicate", async () => {
  const { client, creates } = stub("[]");
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: a status whose chats field is not an array dies named, no create", async () => {
  const { client, creates } = stub(JSON.stringify({ chats: { x: 1 } }));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: a status with no chats field dies named, no create", async () => {
  const { client, creates } = stub(JSON.stringify({ other: 1 }));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: a non-object entry in chats dies named even beside a matching entry", async () => {
  const { client, creates } = stub(JSON.stringify({ chats: [null, { id: "chat-9", title: "T", agent_name: null }] }));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: a matching entry with a missing id dies named instead of resolving a phantom id", async () => {
  const { client, creates } = stub(JSON.stringify({ chats: [{ title: "T", agent_name: null }] }));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: a matching entry with a numeric id dies named instead of resolving a phantom id", async () => {
  const { client, creates } = stub(JSON.stringify({ chats: [{ id: 42, title: "T", agent_name: null }] }));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: a matching entry with an empty id dies named instead of resolving a phantom id", async () => {
  const { client, creates } = stub(JSON.stringify({ chats: [{ id: "", title: "T", agent_name: null }] }));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-status: legitimate shapes resolve unmoved (reuse, empty creates, non-matching creates)", async () => {
  const reuse = stub(JSON.stringify({ chats: [{ id: "chat-9", title: "T", agent_name: null }] }));
  assert.equal(await reuse.client.ensureChat("T", "sam"), "chat-9");
  assert.equal(reuse.creates(), 0);
  const empty = stub(JSON.stringify({ chats: [] }));
  assert.equal(await empty.client.ensureChat("T", "sam"), "chat-new");
  assert.equal(empty.creates(), 1);
  const other = stub(JSON.stringify({ chats: [{ id: "chat-1", title: "Other", agent_name: null }] }));
  assert.equal(await other.client.ensureChat("T", "sam"), "chat-new");
  assert.equal(other.creates(), 1);
});

test("telegram-ensure-status: an unavailable status read still falls through to create (not-OK status, fetch throws)", async () => {
  const notOk = stub("server error", 500);
  assert.equal(await notOk.client.ensureChat("T", "sam"), "chat-new");
  assert.equal(notOk.creates(), 1);
  let creates = 0;
  const throwing = (async (url: unknown) => {
    if (String(url).includes("/api/status/")) throw new Error("network down");
    creates++;
    return new Response(JSON.stringify({ id: "chat-new" }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  assert.equal(await new DashboardSamClient("http://x", () => "tok", throwing).ensureChat("T", "sam"), "chat-new");
  assert.equal(creates, 1);
});
