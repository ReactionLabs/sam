import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

// Tool-turn transient retry parity (2026-12-02, hourly run
// 16:04 EST): completeToolTurn - the path team-runtime's
// coding runs and the CLI memory-tool turn ride - used to
// throw on the first transient HTTP status while
// completeConnectorTurn (both chat loops) retried the same
// statuses in place on the TRANSIENT_RETRY schedule, even
// though provider-retry.ts names "Model tool request
// failed" as one of its three shapes. These tests pin the
// parity: a transient status retries with the same limit,
// delays, and onProviderRetry reporting; a non-transient
// status surfaces on the first attempt; and the standing
// empty-completion contract (one fresh attempt, no retry
// reports) is unchanged.

type Step = { status: number; content?: string };

async function stubServer(steps: Step[]): Promise<{ server: Server; endpoint: string; requests: () => number }> {
  let count = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const step = steps[Math.min(count, steps.length - 1)];
      count++;
      if (step.status !== 200) { res.writeHead(step.status, { "Content-Type": "text/plain" }); res.end("nope"); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: step.content ?? "recovered answer" } }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  return { server, endpoint: `http://127.0.0.1:${port}/chat/completions`, requests: () => count };
}

function providerFor(endpoint: string): { provider: OpenAICompatibleProvider; reports: Array<{ status: number; retry: number; limit: number; delayMs: number }> } {
  const provider = new OpenAICompatibleProvider(endpoint, "test-key");
  const reports: Array<{ status: number; retry: number; limit: number; delayMs: number }> = [];
  provider.onProviderRetry = info => reports.push(info);
  return { provider, reports };
}

const MESSAGES = [{ role: "user", content: "hi" }] as never;

test("a tool turn rides out 529, 529, then answers, reporting each retry", async () => {
  const stub = await stubServer([{ status: 529 }, { status: 529 }, { status: 200 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 3, "two transient failures, one success - no more, no fewer");
    assert.deepEqual(reports, [
      { status: 529, retry: 1, limit: 3, delayMs: 500 },
      { status: 529, retry: 2, limit: 3, delayMs: 1000 },
    ]);
  } finally { stub.server.close(); }
});

test("a tool turn rides out a 429 the same way (the rate-limit class is transient here too)", async () => {
  const stub = await stubServer([{ status: 429 }, { status: 200 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.deepEqual(reports, [{ status: 429, retry: 1, limit: 3, delayMs: 500 }]);
  } finally { stub.server.close(); }
});

test("a persistent 529 exhausts the bounded schedule and then throws the original error", async () => {
  const stub = await stubServer([{ status: 529 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeToolTurn("test-model", MESSAGES, true, false), /Model tool request failed \(HTTP 529\)/);
    assert.equal(stub.requests(), 4, "the first attempt plus TRANSIENT_RETRY_LIMIT retries");
    assert.deepEqual(reports.map(r => r.delayMs), [500, 1000, 2000], "the connector path's backoff schedule, unchanged");
    assert.deepEqual(reports.map(r => r.retry), [1, 2, 3]);
  } finally { stub.server.close(); }
});

test("a non-transient status surfaces on the first attempt with no retry report", async () => {
  const stub = await stubServer([{ status: 400 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeToolTurn("test-model", MESSAGES, true, false), /Model tool request failed \(HTTP 400\)/);
    assert.equal(stub.requests(), 1);
    assert.deepEqual(reports, []);
  } finally { stub.server.close(); }
});

test("the empty-completion contract is unchanged: one fresh attempt, no retry reports", async () => {
  const stub = await stubServer([{ status: 200, content: "<think>reasoning only</think>" }, { status: 200 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    const turn = await provider.completeToolTurn("test-model", MESSAGES, true, false);
    assert.equal(turn.content, "recovered answer");
    assert.equal(stub.requests(), 2, "exactly one fresh attempt after the no-safe-visible completion");
    assert.deepEqual(reports, [], "an empty completion is not a provider retry");
  } finally { stub.server.close(); }
});

test("a persistent no-safe-visible completion still throws after its one fresh attempt", async () => {
  const stub = await stubServer([{ status: 200, content: "<think>reasoning only</think>" }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    await assert.rejects(provider.completeToolTurn("test-model", MESSAGES, true, false), /Model returned no safe visible content/);
    assert.equal(stub.requests(), 2, "the standing contract: two attempts total, never a transient-style loop");
    assert.deepEqual(reports, []);
  } finally { stub.server.close(); }
});
