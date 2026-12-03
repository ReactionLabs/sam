import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MalformedToolCallError, MALFORMED_COMPLETION_ATTEMPTS } from "./openai-compatible.js";

// Connector path payload-shape class (2026-12-02, hourly run
// 22:04 EST): connectorTurnOnce parsed its body with a bare
// JSON.parse and read its message with a plain throw, so an
// unparseable body died as a raw SyntaxError whose message
// echoed a fragment of the response body, a body with no
// choices[0].message died plain as "Invalid model response",
// and a JSON null body died as a TypeError the path's catch
// misnamed "Model connector network error" - all after
// exactly 1 request with 0 malformed reports (scratch proof
// pre-build against the built dist), while both sibling
// paths typed the same class (plain complete() at 19:04,
// the tool path at 21:04) and this function's own tool-call
// rejections already rode MalformedToolCallError. These
// tests pin the parity: both shapes are the typed class
// with content-free details, the historical messages stay
// ("Invalid model JSON response" is the plain path's; the
// no-message message is byte-identical), each rejection is
// reported through onMalformedCompletion and redrawn on
// the MALFORMED_COMPLETION_ATTEMPTS budget on its own
// counter, and a persistent shape throws the typed error
// after the budget - never a SyntaxError, never a network
// error.

type Step = { raw: string };

const GOOD: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: "recovered answer" } }] }) };
const BAD_JSON: Step = { raw: "SECRET-MARKER not json {{{" };
const NO_MESSAGE: Step = { raw: JSON.stringify({ choices: [] }) };
const NULL_BODY: Step = { raw: "null" };
const EMPTY: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: null } }] }) };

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

test("an unparseable connector response body is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([BAD_JSON, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one unparseable draw, one good draw");
    assert.equal(malformed.length, 1, "the rejection was reported once");
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /not valid JSON \(\d+ bytes\)/, "the detail names the check and the body size");
    assert.ok(!malformed[0].detail.includes("SECRET-MARKER"), "no body content enters the detail");
  } finally { stub.server.close(); }
});

test("a persistent unparseable body exhausts the malformed budget and throws the typed error, never a body-echoing SyntaxError", async () => {
  const stub = await stubServer([BAD_JSON]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, []), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model JSON response", "the message is the plain path's payload-shape message");
      assert.match((e as MalformedToolCallError).detail, /not valid JSON/);
      assert.ok(!(e as Error).message.includes("SECRET-MARKER"), "no body content enters the message");
      assert.ok(!(e as MalformedToolCallError).detail.includes("SECRET-MARKER"), "no body content enters the detail");
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("a body with no message is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([NO_MESSAGE, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one no-message draw, one good draw");
    assert.equal(malformed.length, 1, "the rejection was reported once");
    assert.match(malformed[0].detail, /no choices\[0\]\.message/, "the detail names what was missing");
  } finally { stub.server.close(); }
});

test("a persistent no-message body throws the typed error with the historical message, byte-identical", async () => {
  const stub = await stubServer([NO_MESSAGE]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, []), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model response", "the historical message is byte-identical");
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.equal(malformed.length, MALFORMED_COMPLETION_ATTEMPTS, "every rejection was reported");
  } finally { stub.server.close(); }
});

test("a JSON null body reaches the no-message rejection instead of being misnamed a network error", async () => {
  const stub = await stubServer([NULL_BODY]);
  try {
    const { provider } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeConnectorTurn("test-model", MESSAGES, []), (e: unknown) => {
      assert.ok(e instanceof MalformedToolCallError, "the surfaced error is the typed class, not a converted TypeError");
      assert.equal((e as Error).message, "Invalid model response");
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
  } finally { stub.server.close(); }
});

test("a valid connector response is untouched by the new class, and a malformed draw does not consume the empty budget", async () => {
  const stub = await stubServer([GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 1, "no retry was spent on a valid response");
    assert.deepEqual(malformed, []);
  } finally { stub.server.close(); }

  const stub2 = await stubServer([BAD_JSON, EMPTY, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub2.endpoint);
    const turn = await provider.completeConnectorTurn("test-model", MESSAGES, []);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub2.requests(), 3, "unparseable (malformed budget), empty (its own budget), then the good draw");
    assert.equal(malformed.length, 1, "only the unparseable rejection was reported as malformed");
    assert.equal(malformed[0].attempt, 1, "the malformed counter started at 1");
  } finally { stub2.server.close(); }
});
