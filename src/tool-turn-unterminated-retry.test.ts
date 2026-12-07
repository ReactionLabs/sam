import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

// Tool path unterminated-reasoning class (2026-12-02,
// hourly run 20:04 EST): toolTurnOnce throws "Model
// returned unterminated reasoning content" plain when a
// completion is all reasoning with its closing tag
// missing, and completeToolTurn classified it nowhere,
// so a team-runtime coding run or the CLI memory-tool
// turn died on the first attempt (scratch proof pre-build
// against the built dist: threw after exactly 1 request,
// 0 malformed reports), while the plain complete() path
// keys its empty class on that exact message and the
// connector path maps the same condition to "Unsafe
// model output" inside its empty class. These tests pin
// the parity: the shape rides the tool path's standing
// empty budget (one fresh attempt, no malformed report -
// the payload shape was valid, only the reasoning never
// closed), a persistent one throws the original error
// after that one fresh attempt, and a completion that
// carries tool calls beside the unterminated span is
// untouched (the rejection only fires on a content-only
// completion, exactly as toolTurnOnce has always thrown
// it).

type Step = { message: Record<string, unknown> };

const GOOD: Step = { message: { role: "assistant", content: "recovered answer" } };
const UNTERMINATED: Step = { message: { role: "assistant", content: "<think>unterminated private planning" } };

async function stubServer(steps: Step[]): Promise<{ server: Server; endpoint: string; requests: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const step = steps[Math.min(count, steps.length - 1)];
      count++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: step.message }] }));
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

test("an unterminated-reasoning tool completion takes the empty class's one fresh attempt and recovers", async () => {
  const stub = await stubServer([UNTERMINATED, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one unterminated draw, one good draw");
    assert.deepEqual(malformed, [], "a reasoning-only completion is not a malformed report");
  } finally { stub.server.close(); }
});

test("a persistent unterminated-reasoning completion throws the original error after its one fresh attempt", async () => {
  const stub = await stubServer([UNTERMINATED]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeToolTurn("test-model", MESSAGES, true, false), /Model returned unterminated reasoning content/);
    assert.equal(stub.requests(), 2, "the standing empty contract: two attempts total, never a malformed-style loop");
    assert.deepEqual(malformed, []);
  } finally { stub.server.close(); }
});

test("a valid tool-call completion is untouched by the new class: it returns as drawn, no retry spent", async () => {
  // The unterminated check in toolTurnOnce only runs on
  // a string content field; a completion carrying calls
  // and no content validates and returns exactly as it
  // always has, pinned here so the new empty-class entry
  // cannot widen into redrawing good completions.
  const withCall: Step = { message: { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "memory_search", arguments: "{\"query\":\"x\"}" } }] } };
  const stub = await stubServer([withCall, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.tool_calls?.length, 1, "the call completion returned as drawn");
    assert.equal(stub.requests(), 1, "no retry was spent on a valid call completion");
    assert.deepEqual(malformed, []);
  } finally { stub.server.close(); }
});

test("the unterminated class does not consume the malformed budget: a malformed draw after it still redraws", async () => {
  const badCall: Step = { message: { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "run_command", arguments: "{}" } }] } };
  const stub = await stubServer([UNTERMINATED, badCall, GOOD]);
  try {
    const { provider, malformed } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "unterminated (empty budget), malformed (its own budget), then the good draw");
    assert.equal(malformed.length, 1, "only the validator rejection was reported as malformed");
    assert.equal(malformed[0].attempt, 1, "the malformed counter started at 1: the empty-class draw never touched it");
  } finally { stub.server.close(); }
});
