import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS, assembleSse } from "./openai-compatible.js";

// Connector path stream-parse class (2026-12-03, hourly run
// 03:04 EST): assembleSse parsed each SSE data line behind
// a bare catch and skipped whatever failed it, so a
// COMPLETE event that was not valid JSON vanished
// without a trace, and an event that parsed to a
// non-object was skipped just as silently further down.
// Scratch proof pre-build against the built dist: a
// garbled-only stream folded to empty with every defect
// field null (a persistent garbled stream threw the
// false "Empty model response" after 3 requests with 0
// malformed reports); a content event followed by a
// garbled event resolved in 1 request with the
// truncated text as the turn's complete answer; a
// garbled event followed by a valid tool-call event
// returned the call for execution in 1 request; a
// scalar payload event folded to empty, unreported.
// These tests pin the fix: the fold records the first
// defective complete event by kind on
// AssembledSse.parseError (never any of its bytes), the
// SSE branch throws MalformedToolCallError whenever it
// is set, and salvage salvages nothing from remains
// carrying it. The unterminated trailing segment keeps
// the standing ignore - it may be a killed stream's
// incomplete tail. Nothing has executed for such a
// completion, so every redraw is safe.

type Step = { raw: string };

function sse(events: unknown[]): string {
  return events.map(e => "data: " + (typeof e === "string" ? e : JSON.stringify(e)) + "\n\n").join("") + "data: [DONE]\n\n";
}

function ev(delta: Record<string, unknown>): unknown {
  return { choices: [{ delta }] };
}

function callDelta(extra: Record<string, unknown>): Record<string, unknown> {
  return { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "sam_note", arguments: "{\"x\":1}" }, ...extra }] };
}

const GARBLED = "{not json at all";
const GARBLED_ONLY: Step = { raw: sse([GARBLED]) };
const CONTENT_THEN_GARBLED: Step = { raw: sse([ev({ content: "truncated ans" }), GARBLED]) };
const GARBLED_THEN_CALL: Step = { raw: sse([GARBLED, ev(callDelta({}))]) };
const GOOD_SSE: Step = { raw: sse([ev({ content: "recovered answer" })]) };
const GOOD_CALL: Step = { raw: sse([ev(callDelta({}))]) };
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
  provider.onPartial = text => partials.push(text);
  return { provider, malformed, partials };
}

const MESSAGES: Array<Record<string, unknown>> = [{ role: "user", content: "hi" }];
const TOOLS: Array<Record<string, unknown>> = [{ type: "function", function: { name: "sam_note", parameters: { type: "object" } } }];

test("assembleSse records each defective complete event by kind, the first defect wins", () => {
  assert.equal(assembleSse(GARBLED_ONLY.raw).parseError, "a stream event that was not valid JSON");
  assert.equal(assembleSse(sse(["42"])).parseError, "a stream event that was a number");
  assert.equal(assembleSse(sse(["\"a string payload\""])).parseError, "a stream event that was a string");
  assert.equal(assembleSse(sse(["true"])).parseError, "a stream event that was a boolean");
  assert.equal(assembleSse(sse(["[1,2]"])).parseError, "a stream event that was an array");
  assert.equal(assembleSse(sse(["null"])).parseError, "a stream event that was null");
  const two = assembleSse(sse(["42", GARBLED]));
  assert.equal(two.parseError, "a stream event that was a number", "the first defect is the recorded one");
  const secret = assembleSse(sse(["{SECRET-MARKER not json"]));
  assert.equal(secret.parseError, "a stream event that was not valid JSON");
  assert.ok(!secret.parseError.includes("SECRET-MARKER"), "no event bytes enter the record");
});

test("assembleSse leaves legitimate shapes untouched: the trailing fragment and comment events are not defects", () => {
  const clean = assembleSse(GOOD_SSE.raw);
  assert.equal(clean.parseError, null);
  assert.equal(clean.content, "recovered answer");
  const trailing = assembleSse("data: " + JSON.stringify(ev({ content: "kept text" })) + "\n\n" + "data: {\"choices\":[{\"delta\":{\"content\":\"cut");
  assert.equal(trailing.parseError, null, "an unterminated trailing fragment may be a killed stream's tail");
  assert.equal(trailing.content, "kept text", "what arrived before the tail still folds");
  const trailingScalar = assembleSse("data: " + JSON.stringify(ev({ content: "kept text" })) + "\n\n" + "data: 42");
  assert.equal(trailingScalar.parseError, null, "the tail rule covers the unterminated segment whatever it holds");
  const comments = assembleSse(": ping\n\ndata: " + JSON.stringify(ev({ content: "after ping" })) + "\n\n");
  assert.equal(comments.parseError, null, "a comment-only event carries no data line and is not a defect");
  assert.equal(comments.content, "after ping");
  const noTrailingBlank = assembleSse("data: " + JSON.stringify(ev({ content: "whole event" })));
  assert.equal(noTrailingBlank.parseError, null);
  assert.equal(noTrailingBlank.content, "whole event", "a complete final event without a trailing blank line still folds");
});

test("a garbled stream is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([GARBLED_ONLY, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /a stream event that was not valid JSON/);
  } finally { stub.server.close(); }
});

test("a garbled event after content never resolves the truncated text as the answer; the redraw answers whole", async () => {
  const stub = await stubServer([CONTENT_THEN_GARBLED, GOOD_SSE]);
  try {
    const { provider, malformed, partials } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer", "the good draw's answer, not the truncated fold");
    assert.equal(stub.requests(), 2, "the defective draw was redrawn, not resolved");
    assert.equal(malformed.length, 1);
    assert.ok(!partials.some(p => p.includes("truncated ans")), "the truncated text never reached the partial sink");
  } finally { stub.server.close(); }
});

test("a garbled event before a tool call never returns that call for execution; the good draw's call returns whole", async () => {
  const stub = await stubServer([GARBLED_THEN_CALL, GOOD_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(stub.requests(), 2, "the defective draw was redrawn, not executed");
    assert.equal(malformed.length, 1);
    assert.match(malformed[0].detail, /not valid JSON/);
    assert.equal(turn.calls.length, 1, "only the good draw's call returns");
    assert.equal(turn.calls[0].args.x, 1, "the good call's arguments are the ones the model sent");
  } finally { stub.server.close(); }
});

test("a persistent garbled stream exhausts the malformed budget and throws the typed error, never 'Empty model response'", async () => {
  const stub = await stubServer([GARBLED_ONLY]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, TOOLS), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model stream response");
      assert.match((e as MalformedToolCallError).detail, /not valid JSON/);
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("a parse draw leaves the empty budget intact, and a clean streamed call is untouched", async () => {
  const stub = await stubServer([GARBLED_ONLY, EMPTY_JSON, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "the malformed draw and the empty draw each spent only their own budget");
    assert.equal(malformed.length, 1, "only the parse defect reported as malformed");
  } finally { stub.server.close(); }
  const clean = await stubServer([GOOD_CALL]);
  try {
    const { provider, malformed } = providerFor(clean.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(clean.requests(), 1);
    assert.equal(malformed.length, 0);
    assert.equal(turn.calls.length, 1);
    assert.equal(turn.calls[0].name, "sam_note");
    assert.equal(turn.calls[0].args.x, 1);
  } finally { clean.server.close(); }
});
