import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS, assembleSse } from "./openai-compatible.js";

// Connector path stream dropped-call class (2026-12-03,
// hourly run 06:04 EST): assembleSse joins tool-call
// fragments into slots by index and closes with a filter
// that keeps only slots carrying an id or a name. A slot
// that accumulated real argument fragments but never
// received an id or a name was discarded there with no
// record. Scratch proof pre-build against the built dist:
// an arguments-only call at index 0 folded to empty with
// every defect field null; a valid named call at index 0
// beside an arguments-only call at index 1 returned only
// the named call, the second call's arguments vanishing
// unreported; a persistent arguments-only stream threw
// the false "Empty model response" after 3 requests with
// 0 malformed reports. The asymmetry is the tell: an
// id-only call passes the filter and the downstream
// validator grades its missing name as malformed, so
// identity-missing was a graded class everywhere except
// at the fold's own close. These tests pin the fix: the
// fold records the first such slot by kind on
// AssembledSse.droppedCallError (never any fragment),
// the SSE branch throws MalformedToolCallError whenever
// it is set, and salvage salvages nothing from remains
// carrying it. The legitimate closes stay legitimate: a
// slot carrying nothing at all (an empty delta's phantom
// slot) drops silently, a named call with no id keeps
// the synthesized "call" id, and an id-only call still
// passes the filter to the validator's standing grade.
// Nothing has executed for such a completion, so every
// redraw is safe.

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

function argsOnlyDelta(index: number, fragment: string): Record<string, unknown> {
  return { tool_calls: [{ index, function: { arguments: fragment } }] };
}

const ARGS_ONLY: Step = { raw: sse([ev(argsOnlyDelta(0, "{\"x\":")), ev(argsOnlyDelta(0, "1}"))]) };
const MIXED_CALLS: Step = { raw: sse([ev(callDelta({})), ev(argsOnlyDelta(1, "{\"b\":2}"))]) };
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
  narrations: string[];
} {
  const provider = new OpenAICompatibleProvider(endpoint, "test-key");
  const malformed: Array<{ detail: string; attempt: number; limit: number }> = [];
  const partials: string[] = [];
  const narrations: string[] = [];
  provider.onMalformedCompletion = info => malformed.push(info);
  provider.onPartial = text => partials.push(text);
  provider.onNarration = text => narrations.push(text);
  return { provider, malformed, partials, narrations };
}

const MESSAGES: Array<Record<string, unknown>> = [{ role: "user", content: "hi" }];
const TOOLS: Array<Record<string, unknown>> = [{ type: "function", function: { name: "sam_note", parameters: { type: "object" } } }];

test("assembleSse records a call that carried arguments but no name or id, by kind only", () => {
  const a = assembleSse(ARGS_ONLY.raw);
  assert.equal(a.droppedCallError, "a tool call that carried arguments but no name or id");
  assert.deepEqual(a.toolCalls, [], "the unidentifiable call still never returns for execution");
  assert.ok(!String(a.droppedCallError).includes("{"), "no argument fragment enters the record");
  const mixed = assembleSse(MIXED_CALLS.raw);
  assert.equal(mixed.droppedCallError, "a tool call that carried arguments but no name or id");
  assert.equal(mixed.toolCalls.length, 1, "the fold still reports the valid sibling; the branch refuses the whole completion");
  const split = assembleSse(sse([ev(argsOnlyDelta(0, "{\"x\":1}")), ev(argsOnlyDelta(1, "{\"y\":2}"))]));
  assert.equal(split.droppedCallError, "a tool call that carried arguments but no name or id", "the first dropped call is the recorded one");
});

test("assembleSse leaves legitimate closes untouched", () => {
  const clean = assembleSse(GOOD_CALL.raw);
  assert.equal(clean.droppedCallError, null);
  assert.equal(clean.toolCalls.length, 1);
  const phantom = assembleSse(sse([ev({ tool_calls: [{ index: 0, function: {} }] }), ev({ content: "answer text" })]));
  assert.equal(phantom.droppedCallError, null, "a slot carrying nothing at all is an empty delta's phantom; its drop loses nothing");
  assert.equal(phantom.content, "answer text");
  assert.deepEqual(phantom.toolCalls, []);
  const namedNoId = assembleSse(sse([ev({ tool_calls: [{ index: 0, type: "function", function: { name: "sam_note", arguments: "{}" } }] })]));
  assert.equal(namedNoId.droppedCallError, null, "a named call with no id is not this defect");
  assert.equal(namedNoId.toolCalls.length, 1);
  assert.equal(namedNoId.toolCalls[0].id, "call", "the synthesized id fallback is unchanged");
  const idOnly = assembleSse(sse([ev({ tool_calls: [{ index: 0, id: "call9", function: { arguments: "{}" } }] })]));
  assert.equal(idOnly.droppedCallError, null, "an id-only call is not this defect");
  assert.equal(idOnly.toolCalls.length, 1, "it still passes the filter to the downstream validator's standing grade");
});

test("an arguments-only stream is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([ARGS_ONLY, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /a tool call that carried arguments but no name or id/);
  } finally { stub.server.close(); }
});

test("an arguments-only call beside a valid call never lets the sibling execute from that draw; the good draw's call returns whole", async () => {
  const stub = await stubServer([MIXED_CALLS, GOOD_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(stub.requests(), 2, "the defective draw was redrawn, not executed");
    assert.equal(malformed.length, 1);
    assert.match(malformed[0].detail, /a tool call that carried arguments but no name or id/);
    assert.equal(turn.calls.length, 1, "only the good draw's call returns");
    assert.equal(turn.calls[0].args.x, 1, "the good call's arguments are the ones the model sent");
  } finally { stub.server.close(); }
});

test("a persistent arguments-only stream exhausts the malformed budget and throws the typed error, never 'Empty model response'", async () => {
  const stub = await stubServer([ARGS_ONLY]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, TOOLS), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model stream response");
      assert.match((e as MalformedToolCallError).detail, /a tool call that carried arguments but no name or id/);
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("a dropped-call draw leaves the empty budget intact, and a clean streamed call is untouched", async () => {
  const stub = await stubServer([ARGS_ONLY, EMPTY_JSON, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "the malformed draw and the empty draw each spent only their own budget");
    assert.equal(malformed.length, 1, "only the dropped-call defect reported as malformed");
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

test("a stream that dies carrying text and a dropped call salvages nothing: the lost call makes the routing unreliable", async () => {
  const partials: string[] = [];
  const narrations: string[] = [];
  const local = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify(ev({ content: "Narration before the call." })) + "\n\n");
    res.write("data: " + JSON.stringify(ev(argsOnlyDelta(0, "{\"x\":1}"))) + "\n\n");
    setTimeout(() => { res.socket?.destroy(); }, 60);
  });
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  try {
    const port = (local.address() as { port: number }).port;
    const { provider } = providerFor(`http://127.0.0.1:${port}/chat/completions`);
    provider.onPartial = t => partials.push(t);
    provider.onNarration = t => narrations.push(t);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, TOOLS));
    assert.deepEqual(partials, [], "the killed stream's text never reaches the answer channel");
    assert.deepEqual(narrations, [], "nor the narration channel: with a call lost, the text's disposition is unknowable");
  } finally { local.close(); await once(local, "close"); }
});
