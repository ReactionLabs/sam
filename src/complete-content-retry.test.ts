import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

// Plain complete() empty + malformed retry parity (2026-12-02,
// hourly run 19:04 EST): complete() - the path the auth probe,
// the config verify, chat titles, the answer judge, the relay,
// the goldfish checks, and the edit review ride - carried only
// the transient class after the 17:04 run, so completeOnce's
// content failures died on the first attempt while both turn
// paths redrew: an empty or reasoning-only reply, a body that
// is not JSON, a content field of the wrong type. These tests
// pin the parity: the empty shapes take the tool path's one
// fresh attempt; the payload-shape failures are typed
// MalformedCompletionError, reported through
// onMalformedCompletion with a detail naming the check and the
// sizes (never content), and retried on the
// MALFORMED_COMPLETION_ATTEMPTS budget; every historical
// message is byte-identical, and no content failure ever
// enters the transient class (no provider-retry reports).

type Step = { content?: unknown; raw?: string };

async function stubServer(steps: Step[]): Promise<{ server: Server; endpoint: string; requests: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const step = steps[Math.min(count, steps.length - 1)];
      count++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(step.raw ?? JSON.stringify({ choices: [{ message: { role: "assistant", content: step.content ?? "recovered answer" } }] }));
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
  retries: Array<{ status: number; retry: number; limit: number; delayMs: number }>;
} {
  const provider = new OpenAICompatibleProvider(endpoint, "test-key");
  const malformed: Array<{ detail: string; attempt: number; limit: number }> = [];
  const retries: Array<{ status: number; retry: number; limit: number; delayMs: number }> = [];
  provider.onMalformedCompletion = info => malformed.push(info);
  provider.onProviderRetry = info => retries.push(info);
  return { provider, malformed, retries };
}

const REQUEST = { model: "test-model", messages: [{ role: "user", content: "hi" }] } as never;

test("a whitespace-only completion takes the empty class's one fresh attempt and recovers", async () => {
  const stub = await stubServer([{ content: "   " }, {}]);
  try {
    const { provider, malformed, retries } = providerFor(stub.endpoint);
    const res = await provider.complete(REQUEST);
    assert.equal(res.message.content, "recovered answer");
    assert.equal(stub.requests(), 2, "one empty completion, one fresh attempt - no more, no fewer");
    assert.deepEqual(malformed, []);
    assert.deepEqual(retries, [], "an empty completion never enters the transient class");
  } finally { stub.server.close(); }
});

test("a think-only completion takes the empty class's one fresh attempt and recovers", async () => {
  const stub = await stubServer([{ content: "<think>reasoning only</think>" }, {}]);
  try {
    const { provider, malformed, retries } = providerFor(stub.endpoint);
    const res = await provider.complete(REQUEST);
    assert.equal(res.message.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.deepEqual(malformed, []);
    assert.deepEqual(retries, []);
  } finally { stub.server.close(); }
});

test("an unterminated think span takes the empty class's one fresh attempt and recovers", async () => {
  const stub = await stubServer([{ content: "<think>reasoning with no end" }, {}]);
  try {
    const { provider, malformed, retries } = providerFor(stub.endpoint);
    const res = await provider.complete(REQUEST);
    assert.equal(res.message.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.deepEqual(malformed, []);
    assert.deepEqual(retries, []);
  } finally { stub.server.close(); }
});

test("a persistent empty completion surfaces after exactly one fresh attempt, message unchanged", async () => {
  const stub = await stubServer([{ content: "   " }]);
  try {
    const { provider, malformed, retries } = providerFor(stub.endpoint);
    await assert.rejects(provider.complete(REQUEST), /Invalid model response content/);
    assert.equal(stub.requests(), 2, "the first attempt plus the empty class's one fresh attempt");
    assert.deepEqual(malformed, []);
    assert.deepEqual(retries, []);
  } finally { stub.server.close(); }
});

test("an unparseable body joins the malformed class: reported with its size, retried, recovered", async () => {
  const stub = await stubServer([{ raw: "this is not json" }, {}]);
  try {
    const { provider, malformed, retries } = providerFor(stub.endpoint);
    const res = await provider.complete(REQUEST);
    assert.equal(res.message.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.deepEqual(malformed, [{ detail: "the response body was not valid JSON (16 bytes)", attempt: 1, limit: 3 }]);
    assert.deepEqual(retries, [], "a malformed completion never enters the transient class");
  } finally { stub.server.close(); }
});

test("a non-string content field joins the malformed class: the detail names the type, never the content", async () => {
  const stub = await stubServer([{ content: { marker: "CONTENT-MARKER-1904" } }, {}]);
  try {
    const { provider, malformed, retries } = providerFor(stub.endpoint);
    const res = await provider.complete(REQUEST);
    assert.equal(res.message.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.equal(malformed.length, 1);
    assert.equal(malformed[0].detail, "the response content was object, not a string");
    assert.ok(!malformed[0].detail.includes("CONTENT-MARKER-1904"), "the detail never carries content");
    assert.deepEqual(retries, []);
  } finally { stub.server.close(); }
});

test("a persistent malformed body exhausts the bounded budget and then throws the original error", async () => {
  const stub = await stubServer([{ raw: "still not json" }]);
  try {
    const { provider, malformed, retries } = providerFor(stub.endpoint);
    await assert.rejects(provider.complete(REQUEST), /Invalid model JSON response/);
    assert.equal(stub.requests(), 3, "MALFORMED_COMPLETION_ATTEMPTS total attempts, no more");
    assert.deepEqual(malformed.map(m => m.attempt), [1, 2, 3]);
    assert.deepEqual(malformed.map(m => m.limit), [3, 3, 3]);
    assert.deepEqual(retries, []);
  } finally { stub.server.close(); }
});
