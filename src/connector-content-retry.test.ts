import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS } from "./openai-compatible.js";

// Connector path message / content / call-entry class
// (2026-12-02, hourly run 23:04 EST): connectorTurnOnce
// read three payload shapes through unguarded or
// coercing reads. A tool_calls array carrying a null
// entry made the per-call id read throw a TypeError,
// which the function's own catch converted to "Model
// connector network error" - a payload-shape failure
// misnamed a transport failure, after exactly 1 request
// with 0 malformed reports (scratch proof pre-build
// against the built dist). A message that is not an
// object and a content field that is not a string and
// not null both coerced to a null content and rode the
// EMPTY class with no report, so a persistent shape
// surfaced as the false "Empty model response". Both
// sibling paths type this class (plain complete() at
// 19:04, the tool validator at 18:04). These tests pin
// the parity: all three shapes are MalformedToolCallError
// with content-free details, the messages stay (the
// message guard keeps the standing "Invalid model
// response"; the content guard takes the plain path's
// "Invalid model response content"), each rejection is
// reported through onMalformedCompletion and redrawn
// on the MALFORMED_COMPLETION_ATTEMPTS budget on its
// own counter, and the legitimate shapes do not move:
// content null with a valid tool call is the normal
// tool-call completion, and content null with no calls
// still rides the empty class unreported.

type Step = { raw: string };

const GOOD: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: "recovered answer" } }] }) };
const NULL_CALL: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [null] } }] }) };
const NUM_CONTENT: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: 12345 } }] }) };
const OBJ_CONTENT: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: { marker: "SECRET-MARKER" } } }] }) };
const STRING_MESSAGE: Step = { raw: JSON.stringify({ choices: [{ message: "just a string" }] }) };
const ARRAY_MESSAGE: Step = { raw: JSON.stringify({ choices: [{ message: [1, 2] }] }) };
const EMPTY: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: null } }] }) };
const GOOD_CALL: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call1", type: "function", function: { name: "lookup", arguments: "{}" } }] } }] }) };

async function stubServer(steps: Step[]): Promise<{ server: Server; endpoint: string; requests: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const step = steps[Math.min(count, steps.length - 1)];
      count++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(step.raw);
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

const MESSAGES: Array<Record<string, unknown>> = [{ role: "user", content: "hi" }];

test("a null tool-call entry is reported as malformed and redrawn, recovering on the next draw, never as a network error", async () => {
  const stub = await stubServer([NULL_CALL, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one misshapen draw, one good draw");
    assert.equal(malformed.length, 1, "the rejection was reported once");
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /was not an object/, "the detail names the failed check");
  } finally { stub.server.close(); }
});

test("a persistent null tool-call entry exhausts the malformed budget and throws the typed error, never a network error", async () => {
  const stub = await stubServer([NULL_CALL]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, []), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid tool call", "the historical per-call message");
      assert.match((e as MalformedToolCallError).detail, /was not an object/);
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("a non-string content field is reported as malformed and redrawn, with a content-free detail", async () => {
  const stub = await stubServer([OBJ_CONTENT, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one misshapen draw, one good draw");
    assert.equal(malformed.length, 1, "the rejection was reported once");
    assert.match(malformed[0].detail, /content was object, not a string/, "the detail names what the content was");
    assert.ok(!malformed[0].detail.includes("SECRET-MARKER"), "no content enters the detail");
  } finally { stub.server.close(); }
});

test("a persistent numeric content field throws the typed error with the plain path's message, never the false empty line", async () => {
  const stub = await stubServer([NUM_CONTENT]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, []), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model response content", "the plain path's payload-shape message");
      assert.match((e as MalformedToolCallError).detail, /content was number, not a string/);
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.equal(malformed.length, MALFORMED_COMPLETION_ATTEMPTS, "every rejection was reported");
  } finally { stub.server.close(); }
});

test("a message that is not an object is reported as malformed and redrawn, in both its string and array forms", async () => {
  for (const bad of [STRING_MESSAGE, ARRAY_MESSAGE]) {
    const stub = await stubServer([bad, GOOD]);
    try {
      const { provider, malformed } = providerFor(stub.endpoint);
      const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
      assert.equal(turn.content, "recovered answer");
      assert.equal(stub.requests(), 2, "one misshapen draw, one good draw");
      assert.equal(malformed.length, 1, "the rejection was reported once");
      assert.match(malformed[0].detail, /message was (string|an array), not an object/, "the detail names what the message was");
    } finally { stub.server.close(); }
  }
});

test("a persistent non-object message throws the typed error with the standing message, byte-identical", async () => {
  const stub = await stubServer([ARRAY_MESSAGE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, []), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model response", "the standing no-message message is byte-identical");
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.equal(malformed.length, MALFORMED_COMPLETION_ATTEMPTS, "every rejection was reported");
  } finally { stub.server.close(); }
});

test("the legitimate shapes do not move: null content with a valid tool call returns the call, and null content with no calls still rides the empty class unreported", async () => {
  const callStub = await stubServer([GOOD_CALL]);
  try {
    const { provider, malformed } = providerFor(callStub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, null);
    assert.equal(turn.calls.length, 1, "the valid call rides through untouched");
    assert.equal(turn.calls[0].name, "lookup");
    assert.equal(callStub.requests(), 1, "no redraw for a legitimate completion");
    assert.equal(malformed.length, 0, "nothing was reported");
  } finally { callStub.server.close(); }
  const emptyStub = await stubServer([EMPTY, GOOD]);
  try {
    const { provider, malformed } = providerFor(emptyStub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(emptyStub.requests(), 2, "the empty draw was redrawn on the empty class, as before");
    assert.equal(malformed.length, 0, "an empty completion is not a malformed one");
  } finally { emptyStub.server.close(); }
});

test("a malformed draw leaves the empty budget intact: misshapen, then empty, then good still recovers", async () => {
  const stub = await stubServer([NUM_CONTENT, EMPTY, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "one malformed draw, one empty draw, one good draw");
    assert.equal(malformed.length, 1, "only the misshapen draw was reported");
  } finally { stub.server.close(); }
});
