import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider, MALFORMED_COMPLETION_ATTEMPTS } from "./openai-compatible.js";
import { MalformedToolTurnError } from "./memory-tool.js";

// Tool path unparseable-body class (2026-12-02, hourly run
// 21:04 EST): toolTurnOnce threw "Invalid model tool JSON
// response" plain on a body that is not JSON, so
// completeToolTurn classified it nowhere - not malformed
// (not a typed error), not empty, not transient - and a
// team-runtime coding run or the CLI memory-tool turn died
// on the first attempt (scratch proof pre-build against
// the built dist: threw after exactly 1 request, 0
// malformed reports, plain Error, no detail), while the
// plain complete() path typed the same payload-shape
// failure as MalformedCompletionError at 19:04 and the
// tool validator's rejections joined MalformedToolTurnError
// at 18:04. These tests pin the parity: the rejection is
// the typed class with a content-free detail carrying the
// body size only, the historical message is byte-identical,
// it is reported through onMalformedCompletion and redrawn
// on the MALFORMED_COMPLETION_ATTEMPTS budget on its own
// counter (an empty-class draw beside it keeps its own
// budget), and a persistent one throws the typed error
// after the budget.

type Step = { raw: string };

const GOOD: Step = { raw: JSON.stringify({ choices: [{ message: { role: "assistant", content: "recovered answer" } }] }) };
const BAD_JSON: Step = { raw: "SECRET-MARKER not json {{{" };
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

const MESSAGES = [{ role: "user", content: "hi" }] as never;

test("an unparseable tool response body is reported as malformed and redrawn, recovering on the next draw", async () => {
  const stub = await stubServer([BAD_JSON, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one unparseable draw, one good draw");
    assert.equal(malformed.length, 1, "the rejection was reported once");
    assert.equal(malformed[0].attempt, 1);
    assert.equal(malformed[0].limit, MALFORMED_COMPLETION_ATTEMPTS);
    assert.match(malformed[0].detail, /not valid JSON \(\d+ bytes\)/, "the detail names the check and the body size");
    assert.ok(!malformed[0].detail.includes("SECRET-MARKER"), "no body content enters the detail");
  } finally { stub.server.close(); }
});

test("a persistent unparseable body exhausts the malformed budget and throws the typed error with the historical message", async () => {
  const stub = await stubServer([BAD_JSON]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeToolTurn("test-model", MESSAGES, true, false), (e: unknown) => {
      assert.ok(e instanceof MalformedToolTurnError, "the surfaced error is the typed class");
      assert.equal((e as Error).message, "Invalid model tool JSON response", "the historical message is byte-identical");
      assert.match((e as MalformedToolTurnError).detail, /not valid JSON/);
      assert.ok(!(e as MalformedToolTurnError).detail.includes("SECRET-MARKER"), "no body content enters the detail");
      return true;
    });
    assert.equal(stub.requests(), MALFORMED_COMPLETION_ATTEMPTS, "the malformed budget, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3], "every rejection was reported, including the last");
  } finally { stub.server.close(); }
});

test("a valid JSON tool response is untouched by the new class: it returns as drawn, no retry spent", async () => {
  const stub = await stubServer([GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 1, "no retry was spent on a valid response");
    assert.deepEqual(malformed, []);
  } finally { stub.server.close(); }
});

test("the unparseable-body class does not consume the empty budget: an empty draw after it still redraws", async () => {
  const stub = await stubServer([BAD_JSON, EMPTY, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "unparseable (malformed budget), empty (its own budget), then the good draw");
    assert.equal(malformed.length, 1, "only the unparseable rejection was reported as malformed");
    assert.equal(malformed[0].attempt, 1, "the malformed counter started at 1");
  } finally { stub.server.close(); }
});
