import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS, assembleSse } from "./openai-compatible.js";

// Connector path stream-error class (2026-12-03, hourly run
// 00:04 EST): when a connector turn streams, connectorTurnOnce
// folds the SSE body through assembleSse, and the fold skipped
// every event with no choices - including a provider error
// event, the shape a provider emits when a stream fails
// mid-flight after the HTTP 200 is already out. Scratch proof
// pre-build against the built dist: an error-only stream rode
// the empty class and a persistent one surfaced as a false
// "Empty model response" with 0 malformed reports; content
// deltas before the event resolved as the turn's complete
// answer in 1 request; tool-call deltas before the event
// returned for execution in 1 request - calls from a stream
// the provider itself declared failed. These tests pin the
// fix: assembleSse records the first error event as a
// validated type/code token only (its message text never
// enters any surface), and the SSE branch throws
// MalformedToolCallError whenever the token is set, whatever
// arrived before it, so the shape is reported through
// onMalformedCompletion and redrawn on the
// MALFORMED_COMPLETION_ATTEMPTS budget on its own counter,
// leaving the empty budget intact. Nothing has executed for
// such a completion, so every redraw is safe.

type Step = { raw: string };

function sse(events: unknown[]): string {
  return events.map(e => "data: " + (typeof e === "string" ? e : JSON.stringify(e)) + "\n\n").join("") + "data: [DONE]\n\n";
}

const ERR_ONLY: Step = { raw: sse([{ error: { type: "overloaded_error", code: "529", message: "SECRET-MARKER overloaded right now" } }]) };
const CONTENT_THEN_ERR: Step = {
  raw: sse([
    { choices: [{ delta: { content: "partial ans" } }] },
    { error: { type: "server_error", message: "SECRET-MARKER boom" } },
  ]),
};
const CALL_THEN_ERR: Step = {
  raw: sse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "sam_note", arguments: "{\"x\":1}" } }] } }] },
    { error: { type: "server_error", message: "SECRET-MARKER boom" } },
  ]),
};
const GOOD_SSE: Step = { raw: sse([{ choices: [{ delta: { content: "recovered answer" } }] }]) };
const EMPTY_JSON: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: null } }] }) };

async function stubServer(steps: Step[]): Promise<{ server: Server; endpoint: string; requests: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      const step = steps[Math.min(count, steps.length - 1)];
      count++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(step.raw);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return { server, endpoint: `http://127.0.0.1:${port}/chat/completions`, requests: () => count };
}

function providerFor(endpoint: string): {
  provider: OpenAICompatibleProvider;
  malformed: Array<{ detail: string; attempt: number; limit: number }>;
  partials: string[];
} {
  const provider = new OpenAICompatibleProvider(endpoint, "test-key");
  const malformed: Array<{ detail: string; attempt: number; limit: number }> = [];
  const partials: string[] = [];
  provider.onMalformedCompletion = info => malformed.push(info);
  // A partial sink is what makes connector turns stream at all.
  provider.onPartial = text => partials.push(text);
  return { provider, malformed, partials };
}

const MESSAGES: Array<Record<string, unknown>> = [{ role: "user", content: "hi" }];
const TOOLS: Array<Record<string, unknown>> = [{ type: "function", function: { name: "sam_note", parameters: { type: "object" } } }];

test("assembleSse records an error event as a token only, and a clean stream records none", () => {
  const failed = assembleSse(ERR_ONLY.raw);
  assert.equal(failed.streamError, "overloaded_error", "the event's type is the recorded token");
  assert.ok(!JSON.stringify(failed).includes("SECRET-MARKER"), "the error's message text enters no field");
  const clean = assembleSse(GOOD_SSE.raw);
  assert.equal(clean.streamError, null);
  assert.equal(clean.content, "recovered answer");
  const sentence = assembleSse(sse([{ error: "SECRET-MARKER a whole sentence of failure" }]));
  assert.equal(sentence.streamError, "untyped", "a string error that is not a plain token records as untyped");
  assert.ok(!JSON.stringify(sentence).includes("SECRET-MARKER"));
  const coded = assembleSse(sse([{ error: { code: "rate_limit", message: "SECRET-MARKER slow down" } }]));
  assert.equal(coded.streamError, "rate_limit", "a code stands in when no type is named");
});

test("an error-only stream is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([ERR_ONLY, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one failed-stream draw, one good draw");
    assert.equal(malformed.length, 1, "the rejection was reported once");
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /provider error event \(type overloaded_error\)/, "the detail names the event's token");
    assert.ok(!malformed[0].detail.includes("SECRET-MARKER"), "no error text enters the detail");
  } finally { stub.server.close(); }
});

test("content before an error event is never the turn's answer and never reaches the partial sink", async () => {
  const stub = await stubServer([CONTENT_THEN_ERR, GOOD_SSE]);
  try {
    const { provider, malformed, partials } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer", "the good draw answers, not the failed stream's partial");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.deepEqual(partials, ["recovered answer"], "the failed stream's text was never reported as a partial");
  } finally { stub.server.close(); }
});

test("tool calls before an error event never return for execution", async () => {
  const stub = await stubServer([CALL_THEN_ERR, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer");
    assert.deepEqual(turn.calls, [], "no call from the failed stream survives");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
  } finally { stub.server.close(); }
});

test("a persistent error stream exhausts the malformed budget and throws the typed error, never 'Empty model response'", async () => {
  const stub = await stubServer([ERR_ONLY]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, []), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model stream response");
      assert.match((e as MalformedToolCallError).detail, /type overloaded_error/);
      assert.ok(!(e as Error).message.includes("SECRET-MARKER"), "no error text enters the message");
      assert.ok(!(e as MalformedToolCallError).detail.includes("SECRET-MARKER"), "no error text enters the detail");
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("a stream-error draw leaves the empty budget intact", async () => {
  const stub = await stubServer([ERR_ONLY, EMPTY_JSON, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "the malformed draw and the empty draw each spent only their own budget");
    assert.equal(malformed.length, 1, "only the stream error reported as malformed");
  } finally { stub.server.close(); }
});

test("a clean streamed completion is untouched: one request, no reports, the partial routed once", async () => {
  const stub = await stubServer([GOOD_SSE]);
  try {
    const { provider, malformed, partials } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 1);
    assert.equal(malformed.length, 0);
    assert.deepEqual(partials, ["recovered answer"]);
  } finally { stub.server.close(); }
});
