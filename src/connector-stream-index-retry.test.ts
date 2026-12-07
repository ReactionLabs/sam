import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS, SSE_TOOL_CALL_INDEX_MAX, assembleSse } from "./openai-compatible.js";

// Connector path stream-index class (2026-12-03, hourly run
// 01:04 EST): assembleSse joined tool-call deltas by
// row.index with no validation. Scratch proof pre-build
// against the built dist: a negative or fractional index
// became an array property the closing filter never sees
// (the tool call silently dropped, the turn resolving as
// if no call was made); a string index fell through to
// the append fallback on every delta (one call's argument
// fragments split into separate calls); a huge index
// (200,000,000, from a body of a few hundred bytes) made
// the calls array that long and the filter walked the
// sparse array for 7,533 ms. These tests pin the fix:
// a present index must be a non-negative safe integer
// within the fold bound, the first violation is recorded
// by kind on AssembledSse.indexError (never its value),
// the SSE branch throws MalformedToolCallError whenever
// it is set, and salvage salvages nothing from remains
// carrying it. An absent index keeps the append fallback.
// Nothing has executed for such a completion, so every
// redraw is safe.

type Step = { raw: string };

function sse(events: unknown[]): string {
  return events.map(e => "data: " + (typeof e === "string" ? e : JSON.stringify(e)) + "\n\n").join("") + "data: [DONE]\n\n";
}

function callEvent(index: unknown, args: string): unknown {
  return { choices: [{ delta: { tool_calls: [{ index, id: "call1", type: "function", function: { name: "sam_note", arguments: args } }] } }] };
}

const NEGATIVE: Step = { raw: sse([callEvent(-1, "{\"x\":1}")]) };
const STRING_SPLIT: Step = { raw: sse([callEvent("0", "{\"x\":"), callEvent("0", "1}")]) };
const GOOD_SSE: Step = { raw: sse([{ choices: [{ delta: { content: "recovered answer" } }] }]) };
const GOOD_CALL: Step = { raw: sse([callEvent(0, "{\"x\":1}")]) };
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

test("assembleSse records each invalid present index by kind and skips the entry", () => {
  const negative = assembleSse(NEGATIVE.raw);
  assert.equal(negative.indexError, "a negative index");
  assert.deepEqual(negative.toolCalls, [], "the misindexed call never enters the fold");
  const fractional = assembleSse(sse([callEvent(0.5, "{}")]));
  assert.equal(fractional.indexError, "an index that was not an integer");
  const string = assembleSse(STRING_SPLIT.raw);
  assert.equal(string.indexError, "an index that was a string");
  assert.deepEqual(string.toolCalls, [], "no fragment of the split call survives");
  const huge = assembleSse(sse([callEvent(200_000_000, "{}")]));
  assert.equal(huge.indexError, "an index over the fold bound of " + SSE_TOOL_CALL_INDEX_MAX);
  assert.deepEqual(huge.toolCalls, []);
  const atBound = assembleSse(sse([callEvent(SSE_TOOL_CALL_INDEX_MAX, "{}")]));
  assert.equal(atBound.indexError, null, "the bound itself is a usable index");
});

test("assembleSse leaves legitimate index shapes untouched: sane indices join, an absent index appends", () => {
  const joined = assembleSse(sse([callEvent(0, "{\"x\":"), callEvent(0, "1}")]));
  assert.equal(joined.indexError, null);
  assert.equal(joined.toolCalls.length, 1);
  assert.equal(joined.toolCalls[0].function.arguments, "{\"x\":1}", "fragments of one call join on the shared index");
  const noIndex = assembleSse(sse([{ choices: [{ delta: { tool_calls: [{ id: "call1", type: "function", function: { name: "sam_note", arguments: "{}" } }] } }] }]));
  assert.equal(noIndex.indexError, null, "an absent index is not a defect");
  assert.equal(noIndex.toolCalls.length, 1, "the append fallback still folds an indexless call");
});

test("a negative-index stream is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([NEGATIVE, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer");
    assert.deepEqual(turn.calls, [], "the dropped call stays dropped, never half-executed");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /tool call delta with a negative index/);
  } finally { stub.server.close(); }
});

test("a string-index stream never returns its split fragments for execution", async () => {
  const stub = await stubServer([STRING_SPLIT, GOOD_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.match(malformed[0].detail, /an index that was a string/);
    assert.equal(turn.calls.length, 1, "only the good draw's call returns");
    assert.equal(turn.calls[0].args.x, 1, "the good call's arguments are whole");
  } finally { stub.server.close(); }
});

test("a persistent bad-index stream exhausts the malformed budget and throws the typed error, never 'Empty model response'", async () => {
  const stub = await stubServer([NEGATIVE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, TOOLS), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model stream response");
      assert.match((e as MalformedToolCallError).detail, /a negative index/);
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("a bad-index draw leaves the empty budget intact", async () => {
  const stub = await stubServer([NEGATIVE, EMPTY_JSON, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "the malformed draw and the empty draw each spent only their own budget");
    assert.equal(malformed.length, 1, "only the index defect reported as malformed");
  } finally { stub.server.close(); }
});

test("a clean streamed tool call is untouched: one request, no reports, the call whole", async () => {
  const stub = await stubServer([GOOD_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(stub.requests(), 1);
    assert.equal(malformed.length, 0);
    assert.equal(turn.calls.length, 1);
    assert.equal(turn.calls[0].name, "sam_note");
    assert.equal(turn.calls[0].args.x, 1);
  } finally { stub.server.close(); }
});
