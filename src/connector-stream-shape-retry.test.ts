import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS, assembleSse } from "./openai-compatible.js";

// Connector path stream-shape class (2026-12-03, hourly run
// 02:04 EST): assembleSse read every delta field behind a
// typeof guard and silently skipped whatever failed it, so
// a PRESENT field of the wrong type vanished without a
// trace. Scratch proof pre-build against the built dist:
// content 42 and content as an array of parts both folded
// to empty (a persistent non-string content stream threw
// the false "Empty model response" after 3 requests with
// 0 malformed reports); a null tool_calls entry was
// skipped and the turn recovered only through the empty
// class, unreported; a numeric name fragment folded to a
// nameless call; a tool_calls field sent as an object was
// ignored - and worst, arguments sent as an object lost
// every fragment, the fold closed the call on its "{}"
// default, and the call returned for EXECUTION in 1
// request with empty arguments the model never sent.
// These tests pin the fix: the fold records the first
// present-but-wrong-typed field by kind on
// AssembledSse.shapeError (never its value), the SSE
// branch throws MalformedToolCallError whenever it is
// set, and salvage salvages nothing from remains carrying
// it. Null and absent fields stay legitimate everywhere
// they are today. Nothing has executed for such a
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

const BAD_CONTENT: Step = { raw: sse([ev({ content: 42 })]) };
const BAD_ARGS: Step = { raw: sse([ev({ tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "sam_note", arguments: { x: 1 } } }] })]) };
const NULL_ENTRY: Step = { raw: sse([ev({ tool_calls: [null] })]) };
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

test("assembleSse records each wrong-typed present field by kind, the first defect wins", () => {
  assert.equal(assembleSse(BAD_CONTENT.raw).shapeError, "a content field that was a number");
  assert.equal(assembleSse(sse([ev({ content: [{ type: "text", text: "hi" }] })])).shapeError, "a content field that was an array");
  assert.equal(assembleSse(sse([ev({ tool_calls: { index: 0 } })])).shapeError, "a tool_calls field that was not an array");
  assert.equal(assembleSse(NULL_ENTRY.raw).shapeError, "a tool call entry that was not an object");
  assert.equal(assembleSse(sse([ev({ tool_calls: [[{ index: 0 }]] })])).shapeError, "a tool call entry that was not an object");
  assert.equal(assembleSse(sse([ev({ tool_calls: [{ index: 0, id: "call1", function: "sam_note" }] })])).shapeError, "a tool call function that was not an object");
  assert.equal(assembleSse(sse([ev(callDelta({ id: 7 }))])).shapeError, "a tool call id that was not a string");
  assert.equal(assembleSse(sse([ev({ tool_calls: [{ index: 0, id: "call1", function: { name: 42, arguments: "{}" } }] })])).shapeError, "a tool call name that was not a string");
  assert.equal(assembleSse(BAD_ARGS.raw).shapeError, "a tool call arguments field that was not a string");
  const two = assembleSse(sse([ev({ content: 42 }), ev({ tool_calls: [null] })]));
  assert.equal(two.shapeError, "a content field that was a number", "the first defect is the recorded one");
});

test("assembleSse leaves legitimate shapes untouched: null and absent fields are not defects", () => {
  const nullContent = assembleSse(sse([ev({ content: null, tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "sam_note", arguments: "{}" } }] })]));
  assert.equal(nullContent.shapeError, null, "a null content on a tool-call delta is legitimate");
  assert.equal(nullContent.toolCalls.length, 1);
  const fragments = assembleSse(sse([
    ev({ tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "sam_note", arguments: "{\"x\":" } }] }),
    ev({ tool_calls: [{ index: 0, function: { arguments: "1}" } }] }),
  ]));
  assert.equal(fragments.shapeError, null, "continuation deltas omit id and name legitimately");
  assert.equal(fragments.toolCalls[0].function.arguments, "{\"x\":1}", "fragments still join");
  const nullFragments = assembleSse(sse([ev({ tool_calls: [{ index: 0, id: null, function: { name: null, arguments: null } }, { index: 0, id: "call1", function: { name: "sam_note", arguments: "{}" } }] })]));
  assert.equal(nullFragments.shapeError, null, "null fragments read as absent");
  const plain = assembleSse(GOOD_SSE.raw);
  assert.equal(plain.shapeError, null);
  assert.equal(plain.content, "recovered answer");
});

test("a non-string content stream is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([BAD_CONTENT, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /a content field that was a number/);
  } finally { stub.server.close(); }
});

test("an object-arguments stream never returns its call for execution; the good draw's call returns whole", async () => {
  const stub = await stubServer([BAD_ARGS, GOOD_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(stub.requests(), 2, "the misshapen draw was redrawn, not executed");
    assert.equal(malformed.length, 1);
    assert.match(malformed[0].detail, /a tool call arguments field that was not a string/);
    assert.equal(turn.calls.length, 1, "only the good draw's call returns");
    assert.equal(turn.calls[0].args.x, 1, "the good call's arguments are the ones the model sent");
  } finally { stub.server.close(); }
});

test("a null-entry stream joins the malformed class instead of the empty class", async () => {
  const stub = await stubServer([NULL_ENTRY, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1, "the entry defect is reported, not swallowed into the empty class");
    assert.match(malformed[0].detail, /a tool call entry that was not an object/);
  } finally { stub.server.close(); }
});

test("a persistent shape stream exhausts the malformed budget and throws the typed error, never 'Empty model response'", async () => {
  const stub = await stubServer([BAD_CONTENT]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, TOOLS), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model stream response");
      assert.match((e as MalformedToolCallError).detail, /a content field that was a number/);
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("a shape draw leaves the empty budget intact, and a clean streamed call is untouched", async () => {
  const stub = await stubServer([BAD_CONTENT, EMPTY_JSON, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "the malformed draw and the empty draw each spent only their own budget");
    assert.equal(malformed.length, 1, "only the shape defect reported as malformed");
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
