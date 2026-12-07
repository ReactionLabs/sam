import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

// Plain complete() transient retry parity (2026-12-02,
// hourly run 17:04 EST): complete() - the path the auth
// probe, the config verify, chat titles, the answer judge,
// the relay, the goldfish checks, and the edit review ride
// - used to throw on the first transient HTTP status while
// completeConnectorTurn and completeToolTurn retried the
// same statuses in place on the TRANSIENT_RETRY schedule,
// even though provider-retry.ts names "Model request
// failed" as one of its three shapes. These tests pin the
// parity: a transient status retries with the same limit,
// delays, and onProviderRetry reporting; a non-transient
// status surfaces on the first attempt; the abort signal
// cancels a pending retry; and bad content never enters
// this class (it carries no status) - its own classes
// landed at the 2026-12-02 19:04 run in
// complete-content-retry.test.ts.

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

const REQUEST = { model: "test-model", messages: [{ role: "user", content: "hi" }] } as never;

test("a plain completion rides out 529, 529, then answers, reporting each retry", async () => {
  const stub = await stubServer([{ status: 529 }, { status: 529 }, { status: 200 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    const res = await provider.complete(REQUEST);
    assert.equal(res.message.content, "recovered answer");
    assert.equal(stub.requests(), 3, "two transient failures, one success - no more, no fewer");
    assert.deepEqual(reports, [
      { status: 529, retry: 1, limit: 3, delayMs: 500 },
      { status: 529, retry: 2, limit: 3, delayMs: 1000 },
    ]);
  } finally { stub.server.close(); }
});

test("a plain completion rides out a 429 the same way (the rate-limit class is transient here too)", async () => {
  const stub = await stubServer([{ status: 429 }, { status: 200 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    const res = await provider.complete(REQUEST);
    assert.equal(res.message.content, "recovered answer");
    assert.equal(stub.requests(), 2);
    assert.deepEqual(reports, [{ status: 429, retry: 1, limit: 3, delayMs: 500 }]);
  } finally { stub.server.close(); }
});

test("a persistent 529 exhausts the bounded schedule and then throws the original error", async () => {
  const stub = await stubServer([{ status: 529 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    await assert.rejects(provider.complete(REQUEST), /Model request failed \(HTTP 529\)/);
    assert.equal(stub.requests(), 4, "the first attempt plus TRANSIENT_RETRY_LIMIT retries");
    assert.deepEqual(reports.map(r => r.delayMs), [500, 1000, 2000], "the connector path's backoff schedule, unchanged");
    assert.deepEqual(reports.map(r => r.retry), [1, 2, 3]);
  } finally { stub.server.close(); }
});

test("a non-transient status surfaces on the first attempt with no retry report", async () => {
  const stub = await stubServer([{ status: 400 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    await assert.rejects(provider.complete(REQUEST), /Model request failed \(HTTP 400\)/);
    assert.equal(stub.requests(), 1);
    assert.deepEqual(reports, []);
  } finally { stub.server.close(); }
});

test("an abort during the backoff cancels the pending retry and surfaces the original error", async () => {
  const stub = await stubServer([{ status: 529 }, { status: 200 }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    const controller = new AbortController();
    provider.abortSignal = controller.signal;
    // The abort fires from inside the retry report, which the
    // provider makes when the retry is scheduled, before the
    // backoff wait begins - the abort lands inside the backoff
    // by construction. The old form raced a 50ms wall-clock
    // timer against the first request: under load the timer
    // could fire while the first fetch was still in flight
    // (aborting the fetch itself, a different error than the
    // 529 path under test) or after the backoff had ended.
    provider.onProviderRetry = info => { reports.push(info); controller.abort(); };
    const pending = provider.complete(REQUEST);
    await assert.rejects(pending, /Model request failed \(HTTP 529\)/);
    assert.equal(stub.requests(), 1, "the scheduled retry never fired into a closing caller");
    assert.deepEqual(reports, [{ status: 529, retry: 1, limit: 3, delayMs: 500 }], "the retry was scheduled and reported before the abort landed");
  } finally { stub.server.close(); }
});

test("bad content never enters the transient class: reasoning-only content takes the empty class's fresh attempt, no retry reports", async () => {
  // Revised at the 2026-12-02 19:04 run: this pin used to read
  // "bad content throws on the first attempt" - the half that
  // still holds is the transient half (bad content carries no
  // HTTP status, earns no provider-retry report, and surfaces
  // with its historical message). Reasoning-only content is
  // an empty completion, and the empty class's one fresh
  // attempt (complete-content-retry.test.ts) now runs before
  // it surfaces, so a persistent stub reads two requests.
  const stub = await stubServer([{ status: 200, content: "<think>reasoning only</think>" }]);
  try {
    const { provider, reports } = providerFor(stub.endpoint);
    await assert.rejects(provider.complete(REQUEST), /Model returned no safe visible content/);
    assert.equal(stub.requests(), 2, "the first attempt plus the empty class's one fresh attempt - never a transient retry");
    assert.deepEqual(reports, []);
  } finally { stub.server.close(); }
});
