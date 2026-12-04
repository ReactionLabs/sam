import test from "node:test";
import assert from "node:assert/strict";
import { DashboardSamClient } from "./telegram.js";

// The dashboard-client status entry-field shapes
// (2026-12-04, hourly run 05:04 EST): ensureChat graded
// its status payload at the 13:04 run (envelope, chats
// array, entry object-ness, the found entry's id) but
// nothing inside an entry, while the reuse verdict keys
// on exactly those fields - the find compares each
// entry's title and agent_name against the requested
// title and profile. A title carried as a number or an
// object, or an agent_name carried as a number, an
// object, or a boolean, beside an otherwise matching
// entry all silently failed the comparison and resolved
// by creating a duplicate chat - a misshapen status read
// as "no existing chat", the pile-up ensureChat exists
// to prevent. Every entry's present, non-null title and
// agent_name must now be strings, else the standing named
// error with no create attempted. Absent or null fields
// keep their standing reads, and the legitimate reuse /
// create / availability-fallthrough shapes stay unmoved.
const INVALID = "SAM dashboard returned an invalid response";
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
const chats = (entries: unknown[]) => JSON.stringify({ chats: entries });

test("telegram-ensure-entry-fields: a title carried as a number dies named instead of creating a duplicate", async () => {
  const { client, creates } = stub(chats([{ id: "chat-9", title: 42, agent_name: null }]));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-entry-fields: a title carried as an object dies named, no payload bytes", async () => {
  const { client, creates } = stub(chats([{ id: "chat-9", title: { t: "marker-title" }, agent_name: null }]));
  await assert.rejects(() => client.ensureChat("T", "sam"), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.equal(e.message, INVALID);
    assert.ok(!e.message.includes("marker-title"));
    return true;
  });
  assert.equal(creates(), 0);
});

test("telegram-ensure-entry-fields: a title carried as an array dies named", async () => {
  const { client, creates } = stub(chats([{ id: "chat-9", title: ["T"], agent_name: null }]));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-entry-fields: an agent_name carried as a number dies named instead of creating a duplicate", async () => {
  const { client, creates } = stub(chats([{ id: "chat-9", title: "T", agent_name: 42 }]));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-entry-fields: an agent_name carried as an object dies named", async () => {
  const { client, creates } = stub(chats([{ id: "chat-9", title: "T", agent_name: { name: "sam" } }]));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-entry-fields: an agent_name carried as a boolean dies named", async () => {
  const { client, creates } = stub(chats([{ id: "chat-9", title: "T", agent_name: true }]));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-entry-fields: a misshapen entry dies named even beside a matching entry, no create", async () => {
  const { client, creates } = stub(chats([
    { id: "chat-1", title: "Other", agent_name: 42 },
    { id: "chat-9", title: "T", agent_name: null },
  ]));
  await assert.rejects(() => client.ensureChat("T", "sam"), named(INVALID));
  assert.equal(creates(), 0);
});

test("telegram-ensure-entry-fields: legitimate reuse shapes resolve unmoved (string agent_name, null agent_name, absent agent_name)", async () => {
  const namedProfile = stub(chats([{ id: "chat-9", title: "T", agent_name: "dip" }]));
  assert.equal(await namedProfile.client.ensureChat("T", "dip"), "chat-9");
  assert.equal(namedProfile.creates(), 0);
  const core = stub(chats([{ id: "chat-9", title: "T", agent_name: null }]));
  assert.equal(await core.client.ensureChat("T", "sam"), "chat-9");
  assert.equal(core.creates(), 0);
  const absent = stub(chats([{ id: "chat-9", title: "T" }]));
  assert.equal(await absent.client.ensureChat("T", "sam"), "chat-9");
  assert.equal(absent.creates(), 0);
});

test("telegram-ensure-entry-fields: absent or null key fields keep their standing reads (no match, create)", async () => {
  const absentTitle = stub(chats([{ id: "chat-9", agent_name: null }]));
  assert.equal(await absentTitle.client.ensureChat("T", "sam"), "chat-new");
  assert.equal(absentTitle.creates(), 1);
  const nullTitle = stub(chats([{ id: "chat-9", title: null, agent_name: null }]));
  assert.equal(await nullTitle.client.ensureChat("T", "sam"), "chat-new");
  assert.equal(nullTitle.creates(), 1);
});

test("telegram-ensure-entry-fields: legitimate create shapes resolve unmoved (non-matching entry, empty list)", async () => {
  const other = stub(chats([{ id: "chat-1", title: "Other", agent_name: "dip" }]));
  assert.equal(await other.client.ensureChat("T", "sam"), "chat-new");
  assert.equal(other.creates(), 1);
  const empty = stub(chats([]));
  assert.equal(await empty.client.ensureChat("T", "sam"), "chat-new");
  assert.equal(empty.creates(), 1);
});
