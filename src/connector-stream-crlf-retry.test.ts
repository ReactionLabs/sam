import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS, assembleSse } from "./openai-compatible.js";

// Connector path stream-framing class (2026-12-03, hourly
// run 05:04 EST): assembleSse split the body into events
// on /\n\n/ and into lines on "\n", so it recognized
// only LF framing, while the codebase's other SSE reader
// (connectors.ts) splits on /\r?\n\r?\n/ - some providers
// and gateways terminate SSE lines with CRLF. Scratch
// proof pre-build against the built dist: a two-event
// CRLF content stream and a two-event CRLF tool-call
// stream both folded to empty with EVERY defect field
// null - the whole body collapsed into one unterminated
// segment, its data lines concatenated into one
// unparseable blob, and the parse failure was not even
// recorded because the segment counted as the incomplete
// tail. A single-event CRLF stream folded fine and a
// CRLF error event still recorded its token, so only
// multi-event streams - every real streamed answer and
// every joined tool call - were lost: in a turn, a
// persistent CRLF stream threw the false "Empty model
// response" with 0 malformed reports, and a killed CRLF
// stream salvaged nothing though its text fully arrived.
// These tests pin the fix: the fold splits events on
// /\r?\n\r?\n/ and lines on /\r?\n/, so a well-formed
// CRLF stream folds exactly like its LF twin (CRLF is
// legitimate framing, never reported), a defect inside
// CRLF framing records and throws like its LF twin, and
// the unterminated-tail rule is unchanged, so a killed
// CRLF stream's complete events fold and salvage yields
// what arrived.

type Step = { raw: string };

function sse(events: unknown[], eol = "\n"): string {
  return events.map(e => "data: " + (typeof e === "string" ? e : JSON.stringify(e)) + eol + eol).join("") + "data: [DONE]" + eol + eol;
}

function crlf(events: unknown[]): string {
  return sse(events, "\r\n");
}

function ev(delta: Record<string, unknown>): unknown {
  return { choices: [{ delta }] };
}

function callDelta(args: string, name?: string): Record<string, unknown> {
  return { tool_calls: [{ index: 0, id: "call1", type: "function", function: { ...(name ? { name } : {}), arguments: args } }] };
}

const CRLF_CONTENT: Step = { raw: crlf([ev({ content: "Hello " }), ev({ content: "world" })]) };
const CRLF_CALL: Step = { raw: crlf([ev(callDelta("{\"x\":", "sam_note")), ev(callDelta("1}"))]) };
const CRLF_BAD_DELTA: Step = { raw: crlf([{ choices: [{ delta: "hello" }] }]) };
const CRLF_GARBLED: Step = { raw: crlf(["{not json"]) };
const GOOD_SSE: Step = { raw: sse([ev({ content: "recovered answer" })]) };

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

test("assembleSse folds a CRLF content stream exactly like its LF twin, with no defect recorded", () => {
  const a = assembleSse(CRLF_CONTENT.raw);
  assert.equal(a.content, "Hello world");
  assert.equal(a.streamError, null);
  assert.equal(a.parseError, null, "CRLF framing is legitimate, not a parse defect");
  assert.equal(a.choiceError, null);
  assert.equal(a.shapeError, null);
  assert.equal(a.indexError, null);
  const lfTwin = assembleSse(sse([ev({ content: "Hello " }), ev({ content: "world" })]));
  assert.equal(a.content, lfTwin.content);
});

test("assembleSse joins CRLF tool-call deltas by index into the one call the model sent", () => {
  const a = assembleSse(CRLF_CALL.raw);
  assert.equal(a.toolCalls.length, 1);
  assert.equal(a.toolCalls[0].function.name, "sam_note");
  assert.equal(a.toolCalls[0].function.arguments, "{\"x\":1}", "both argument fragments joined, in order");
  assert.equal(a.indexError, null);
  assert.equal(a.shapeError, null);
});

test("assembleSse reads usage and error events through CRLF framing", () => {
  const usage = assembleSse(crlf([ev({ content: "hi" }), { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }]));
  assert.equal(usage.content, "hi");
  assert.equal(usage.usage?.totalTokens, 5);
  const err = assembleSse(crlf([{ error: { type: "server_error", message: "boom" } }]));
  assert.equal(err.streamError, "server_error");
});

test("assembleSse folds mixed LF and CRLF framing in one body", () => {
  const mixed = "data: " + JSON.stringify(ev({ content: "one " })) + "\n\n"
    + "data: " + JSON.stringify(ev({ content: "two" })) + "\r\n\r\n"
    + "data: [DONE]\r\n\r\n";
  const a = assembleSse(mixed);
  assert.equal(a.content, "one two");
  assert.equal(a.parseError, null);
  assert.equal(a.choiceError, null);
});

test("a defect inside CRLF framing records exactly like its LF twin", () => {
  assert.equal(assembleSse(CRLF_BAD_DELTA.raw).choiceError, "a delta field that was a string");
  assert.equal(assembleSse(CRLF_GARBLED.raw).parseError, "a stream event that was not valid JSON");
  assert.equal(assembleSse(crlf([ev({ content: 42 })])).shapeError, "a content field that was a number");
  const badIndex = assembleSse(crlf([ev({ tool_calls: [{ index: -1, id: "c", function: { name: "n", arguments: "{}" } }] })]));
  assert.equal(badIndex.indexError, "a negative index");
});

test("a killed CRLF stream's complete events fold and its trailing fragment stays ignored", () => {
  const killed = "data: " + JSON.stringify(ev({ content: "arrived " })) + "\r\n\r\n"
    + "data: " + JSON.stringify(ev({ content: "text" })) + "\r\n\r\n"
    + "data: {\"choices\":[{\"delta\":{\"content\":\"par";
  const a = assembleSse(killed);
  assert.equal(a.content, "arrived text", "what fully arrived is what the fold yields, so salvage can keep it");
  assert.equal(a.parseError, null, "an unterminated trailing fragment may be a killed stream's tail");
});

test("a CRLF content stream resolves in one request with the full answer and no malformed report", async () => {
  const stub = await stubServer([CRLF_CONTENT]);
  try {
    const { provider, malformed, partials } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "Hello world");
    assert.equal(stub.requests(), 1, "a well-formed CRLF stream is not redrawn");
    assert.equal(malformed.length, 0);
    assert.ok(partials.some(p => p.includes("Hello world")), "the answer reached the partial sink");
  } finally { stub.server.close(); }
});

test("a CRLF tool-call stream returns its call for execution in one request, whole", async () => {
  const stub = await stubServer([CRLF_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(stub.requests(), 1);
    assert.equal(malformed.length, 0);
    assert.equal(turn.calls.length, 1);
    assert.equal(turn.calls[0].name, "sam_note");
    assert.equal(turn.calls[0].args.x, 1, "the joined arguments are the ones the model sent");
  } finally { stub.server.close(); }
});

test("a misshapen delta inside CRLF framing is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([CRLF_BAD_DELTA, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.match(malformed[0].detail, /a delta field that was a string/);
  } finally { stub.server.close(); }
});

test("a persistent garbled CRLF stream exhausts the malformed budget and throws the typed error, never 'Empty model response'", async () => {
  const stub = await stubServer([CRLF_GARBLED]);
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
