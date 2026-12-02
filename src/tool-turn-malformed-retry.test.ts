import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MALFORMED_COMPLETION_ATTEMPTS } from "./openai-compatible.js";
import { MalformedToolTurnError, validateToolTurn } from "./memory-tool.js";

// Tool validator malformed class (2026-12-02, hourly run
// 18:04 EST): validateToolTurn's rejections used to be
// plain Errors, so completeToolTurn's retry classes could
// not see them - a malformed tool completion (unsupported
// tool, too many calls, duplicate id, bad content shape)
// died on the first attempt with no malformed report,
// while completeConnectorTurn retries its
// MalformedToolCallError class on the
// MALFORMED_COMPLETION_ATTEMPTS budget; and the
// validator's own "Empty model response" bypassed the
// tool path's empty class, whose messages did not
// include it. These tests pin the parity: the validator
// throws the typed error with a content-free detail and
// byte-identical messages, a malformed completion is
// reported and redrawn on the malformed budget, a
// persistent one throws the original error after the
// budget, and the validator's empty rides the standing
// one-fresh-attempt empty contract.

type Step = { message: Record<string, unknown> };

const GOOD: Step = { message: { role: "assistant", content: "recovered answer" } };
const BAD_CALL: Step = { message: { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "run_command", arguments: "{}" } }] } };
const EMPTY: Step = { message: { role: "assistant", content: null } };

async function stubServer(steps: Step[]): Promise<{ server: Server; endpoint: string; requests: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const step = steps[Math.min(count, steps.length - 1)];
      count++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: step.message }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return { server, endpoint: `http://127.0.0.1:${port}/chat/completions`, requests: () => count };
}

function providerFor(endpoint: string): { provider: OpenAICompatibleProvider; malformed: Array<{ detail: string; attempt: number; limit: number }> } {
  const provider = new OpenAICompatibleProvider(endpoint, "test-key");
  const malformed: Array<{ detail: string; attempt: number; limit: number }> = [];
  provider.onMalformedCompletion = info => malformed.push(info);
  return { provider, malformed };
}

const MESSAGES = [{ role: "user", content: "hi" }] as never;
const call = (id: string, name = "memory_search") => ({ id, type: "function", function: { name, arguments: "{\"query\":\"x\"}" } });

test("the validator's malformed rejections are typed, detailed, and message-identical", () => {
  const cases: Array<{ value: unknown; message: RegExp; detail: RegExp }> = [
    { value: null, message: /Invalid model tool response/, detail: /null/ },
    { value: { content: 42, tool_calls: [call("a")] }, message: /Invalid tool response content/, detail: /number/ },
    { value: { content: "x".repeat(100_001) }, message: /Tool response content too long/, detail: /100001 chars/ },
    { value: { content: null, tool_calls: [call("a"), call("b"), call("c"), call("d")] }, message: /At most three/, detail: /4 tool calls/ },
    { value: { content: null, tool_calls: [call("a", "run_command")] }, message: /Unsupported or malformed/, detail: /does not offer/ },
    { value: { content: null, tool_calls: [call("a"), call("a")] }, message: /Unsupported or malformed/, detail: /appeared twice/ },
  ];
  for (const c of cases) {
    assert.throws(() => validateToolTurn(c.value, true), (e: unknown) => {
      assert.ok(e instanceof MalformedToolTurnError, "the rejection is the typed class");
      assert.match((e as Error).message, c.message, "the historical message is unchanged");
      assert.match((e as MalformedToolTurnError).detail, c.detail, "the detail names the check and the sizes");
      return true;
    });
  }
  // The detail never carries content: an oversized content
  // rejection names the length only.
  assert.throws(() => validateToolTurn({ content: "SECRET-TEXT " + "x".repeat(100_001) }), (e: unknown) => {
    assert.ok(e instanceof MalformedToolTurnError);
    assert.ok(!(e as MalformedToolTurnError).detail.includes("SECRET-TEXT"), "no response content enters the detail");
    return true;
  });
  // The empty rejection stays a plain Error: it is the
  // empty class, not the malformed class.
  assert.throws(() => validateToolTurn({}), (e: unknown) => {
    assert.ok(e instanceof Error && !(e instanceof MalformedToolTurnError));
    assert.match((e as Error).message, /Empty model response/);
    return true;
  });
  // A valid turn still validates exactly as before.
  assert.deepEqual(validateToolTurn({ content: null, tool_calls: [call("one")] }), { content: null, tool_calls: [call("one")] });
});

test("a malformed tool completion is reported and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([BAD_CALL, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one malformed draw, one good draw");
    assert.equal(malformed.length, 1, "the rejection was reported once");
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /does not offer/);
  } finally { stub.server.close(); }
});

test("a persistent malformed completion exhausts the malformed budget and throws the original error", async () => {
  const stub = await stubServer([BAD_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeToolTurn("test-model", MESSAGES, true, false), (e: unknown) => {
      assert.ok(e instanceof MalformedToolTurnError, "the surfaced error is the validator's own");
      assert.match((e as Error).message, /Unsupported or malformed tool call/);
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the connector path's malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("the malformed and transient budgets are separate counters on one turn", async () => {
  const stub = await stubServer([BAD_CALL, BAD_CALL, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "two malformed draws inside the budget, then the good draw");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2]);
  } finally { stub.server.close(); }
});

test("the validator's empty completion rides the empty class: one fresh attempt, no malformed report", async () => {
  const stub = await stubServer([EMPTY, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "exactly one fresh attempt after the empty completion");
    assert.deepEqual(malformed, [], "an empty completion is not a malformed report");
  } finally { stub.server.close(); }
});

test("a persistent validator empty still throws after its one fresh attempt", async () => {
  const stub = await stubServer([EMPTY]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeToolTurn("test-model", MESSAGES, true, false), /Empty model response/);
    assert.equal(stub.requests(), 2, "the standing empty contract: two attempts total, never a malformed-style loop");
    assert.deepEqual(malformed, []);
  } finally { stub.server.close(); }
});
