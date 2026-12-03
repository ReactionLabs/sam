import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS, assembleSse } from "./openai-compatible.js";

// Connector path stream-container class (2026-12-03, hourly
// run 04:04 EST): assembleSse graded a streamed event's
// delta FIELDS (the 01:04 index run, the 02:04 shape run)
// and its parse step (03:04), but read the CONTAINER that
// carries the delta - choices, the choice entry, the
// delta/message - behind optional chaining, so a present-
// but-wrong-typed container was skipped with the same
// continue a choiceless usage event legitimately takes.
// Scratch proof pre-build against the built dist (every
// shape folded with every defect field null): a choice
// entry sent as a string or null, a delta sent as a
// string, a number, or an array, and a message sent as a
// string all folded to empty, unreported; a content event
// followed by a misshapen-delta event resolved in 1
// request with the truncated text as the turn's complete
// answer; a misshapen-delta event followed by a valid
// tool-call event returned the call for execution in 1
// request; a persistent delta-as-string stream threw the
// false "Empty model response" after 3 requests with 0
// malformed reports. These tests pin the fix: the fold
// records the first misshapen container by kind on
// AssembledSse.choiceError (never any value), the SSE
// branch throws MalformedToolCallError whenever it is
// set, and salvage salvages nothing from remains carrying
// it. The legitimate containers stay legitimate: no
// choices key, an empty choices array (the usage-only
// final event), a null delta beside a real message, a
// role-only delta, and a choice carrying neither delta
// nor message. Nothing has executed for such a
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

const DELTA_STRING: Step = { raw: sse([{ choices: [{ delta: "hello" }] }]) };
const CONTENT_THEN_BAD_DELTA: Step = { raw: sse([ev({ content: "truncated ans" }), { choices: [{ delta: "rest of answer" }] }]) };
const BAD_DELTA_THEN_CALL: Step = { raw: sse([{ choices: [{ delta: 42 }] }, ev(callDelta({}))]) };
const CHOICE_STRING: Step = { raw: sse([{ choices: ["nope"] }]) };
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

test("assembleSse records each misshapen container by kind, the first defect wins", () => {
  assert.equal(assembleSse(sse([{ choices: { 0: { delta: { content: "hi" } } } }])).choiceError, "a choices field that was an object");
  assert.equal(assembleSse(sse([{ choices: "nope" }])).choiceError, "a choices field that was a string");
  assert.equal(assembleSse(sse([{ choices: ["nope"] }])).choiceError, "a choice entry that was a string");
  assert.equal(assembleSse(sse([{ choices: [null] }])).choiceError, "a choice entry that was null");
  assert.equal(assembleSse(sse([{ choices: [[1]] }])).choiceError, "a choice entry that was an array");
  assert.equal(assembleSse(sse([{ choices: [{ delta: "hello" }] }])).choiceError, "a delta field that was a string");
  assert.equal(assembleSse(sse([{ choices: [{ delta: 42 }] }])).choiceError, "a delta field that was a number");
  assert.equal(assembleSse(sse([{ choices: [{ delta: [] }] }])).choiceError, "a delta field that was an array");
  assert.equal(assembleSse(sse([{ choices: [{ message: "hello" }] }])).choiceError, "a message field that was a string");
  assert.equal(assembleSse(sse([{ choices: [{ delta: null, message: 42 }] }])).choiceError, "a message field that was a number");
  const two = assembleSse(sse([{ choices: [{ delta: "x" }] }, { choices: ["nope"] }]));
  assert.equal(two.choiceError, "a delta field that was a string", "the first defect is the recorded one");
  const secret = assembleSse(sse([{ choices: [{ delta: "SECRET-MARKER" }] }]));
  assert.equal(secret.choiceError, "a delta field that was a string");
  assert.ok(!secret.choiceError.includes("SECRET-MARKER"), "no container value enters the record");
});

test("assembleSse leaves legitimate containers untouched", () => {
  const clean = assembleSse(GOOD_SSE.raw);
  assert.equal(clean.choiceError, null);
  assert.equal(clean.content, "recovered answer");
  const usageOnly = assembleSse(sse([{ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }]));
  assert.equal(usageOnly.choiceError, null, "an empty choices array is the usage-only final event, not a defect");
  assert.equal(usageOnly.usage?.totalTokens, 5);
  const noChoices = assembleSse(sse([{ usage: { prompt_tokens: 3, completion_tokens: 2 } }]));
  assert.equal(noChoices.choiceError, null, "an event with no choices key is not a defect");
  assert.equal(noChoices.usage?.totalTokens, 5);
  const nullDelta = assembleSse(sse([{ choices: [{ delta: null, message: { content: "from message" } }] }]));
  assert.equal(nullDelta.choiceError, null, "a null delta beside a real message is legitimate");
  assert.equal(nullDelta.content, "from message");
  const nullChoices = assembleSse(sse([{ choices: null, usage: { prompt_tokens: 1, completion_tokens: 1 } }]));
  assert.equal(nullChoices.choiceError, null, "a null choices field omits the container, like a null field omits a fragment");
  const roleOnly = assembleSse(sse([ev({ role: "assistant" })]));
  assert.equal(roleOnly.choiceError, null, "a role-only delta is a legitimate opening delta");
  const bareChoice = assembleSse(sse([{ choices: [{ finish_reason: "stop" }] }]));
  assert.equal(bareChoice.choiceError, null, "a choice carrying neither delta nor message is not a defect");
});

test("a misshapen-delta stream is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([DELTA_STRING, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /a delta field that was a string/);
  } finally { stub.server.close(); }
});

test("a misshapen delta after content never resolves the truncated text as the answer; the redraw answers whole", async () => {
  const stub = await stubServer([CONTENT_THEN_BAD_DELTA, GOOD_SSE]);
  try {
    const { provider, malformed, partials } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer", "the good draw's answer, not the truncated fold");
    assert.equal(stub.requests(), 2, "the defective draw was redrawn, not resolved");
    assert.equal(malformed.length, 1);
    assert.ok(!partials.some(p => p.includes("truncated ans")), "the truncated text never reached the partial sink");
  } finally { stub.server.close(); }
});

test("a misshapen delta before a tool call never returns that call for execution; the good draw's call returns whole", async () => {
  const stub = await stubServer([BAD_DELTA_THEN_CALL, GOOD_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(stub.requests(), 2, "the defective draw was redrawn, not executed");
    assert.equal(malformed.length, 1);
    assert.match(malformed[0].detail, /a delta field that was a number/);
    assert.equal(turn.calls.length, 1, "only the good draw's call returns");
    assert.equal(turn.calls[0].args.x, 1, "the good call's arguments are the ones the model sent");
  } finally { stub.server.close(); }
});

test("a persistent misshapen-delta stream exhausts the malformed budget and throws the typed error, never 'Empty model response'", async () => {
  const stub = await stubServer([DELTA_STRING]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, TOOLS), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model stream response");
      assert.match((e as MalformedToolCallError).detail, /a delta field that was a string/);
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
  const choiceStub = await stubServer([CHOICE_STRING, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(choiceStub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, TOOLS);
    assert.equal(turn.content, "recovered answer", "a misshapen choice entry redraws the same way");
    assert.equal(choiceStub.requests(), 2);
    assert.match(malformed[0].detail, /a choice entry that was a string/);
  } finally { choiceStub.server.close(); }
});

test("a container draw leaves the empty budget intact, and a clean streamed call is untouched", async () => {
  const stub = await stubServer([DELTA_STRING, EMPTY_JSON, GOOD_SSE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "the malformed draw and the empty draw each spent only their own budget");
    assert.equal(malformed.length, 1, "only the container defect reported as malformed");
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
