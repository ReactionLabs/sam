import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addConnector, testConnector, type Connector } from "./connectors.js";

// The MCP response reader (parseResponse, under testConnector)
// used to JSON.parse raw on both branches and, on the SSE
// branch, take the first data line starting with "{" across
// all events as the response: a garbled or non-JSON body died
// on a raw SyntaxError echoing body bytes, a response split
// across one event's data lines died the same way, and a
// notification sent before the response was taken as the
// response and died on a misleading ID mismatch. These tests
// pin the named error (no body bytes, no parser message), the
// per-event multi-line join, and the response-shaped pick,
// with the standing refusals (no JSON-RPC event, Invalid MCP
// response, ID mismatch on a response-less stream) unmoved.

type InitResponder = (id: unknown) => Response;

async function withConnector(init: InitResponder, run: (c: Connector) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "sam-mcp-parse-"));
  const originalFetch = globalThis.fetch;
  const oldKey = process.env.SAM_MCP_TOKEN_TEST;
  const oldHosts = process.env.SAM_MCP_ALLOWED_HOSTS;
  try {
    process.env.SAM_MCP_ALLOWED_HOSTS = "mcp.secondshiftos.com";
    process.env.SAM_MCP_TOKEN_TEST = "fake-local-test-token";
    const c = addConnector(root, "Mock", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_TEST");
    globalThis.fetch = async (_input, initArg) => {
      const request = JSON.parse(String(initArg?.body)) as { id?: unknown; method: string };
      if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (request.method === "initialize") return init(request.id);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "whoami" }] } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    await run(c);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.SAM_MCP_TOKEN_TEST; else process.env.SAM_MCP_TOKEN_TEST = oldKey;
    if (oldHosts === undefined) delete process.env.SAM_MCP_ALLOWED_HOSTS; else process.env.SAM_MCP_ALLOWED_HOSTS = oldHosts;
    rmSync(root, { recursive: true, force: true });
  }
}

const sse = (body: string) => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
const plain = (body: string) => new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
const initResult = (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18" } });

test("a plain body that is not JSON dies on the named error, with no body bytes in it", async () => {
  await withConnector(
    () => plain("<html><head><title>Bad Gateway</title></head><body>proxy error page</body></html>"),
    async (c) => {
      await assert.rejects(testConnector(c), (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.match(e.message, /not valid JSON/);
        assert.equal(e.message.includes("Bad Gateway"), false);
        assert.equal(e.message.includes("<html"), false);
        assert.equal(e instanceof SyntaxError, false);
        return true;
      });
    },
  );
});

test("an SSE stream whose only payload is garbled dies on the named error, with no payload bytes in it", async () => {
  await withConnector(
    () => sse('data: {"jsonrpc":"2.0","id": BROKEN\n\n'),
    async (c) => {
      await assert.rejects(testConnector(c), (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.match(e.message, /not valid JSON/);
        assert.equal(e.message.includes("BROKEN"), false);
        assert.equal(e instanceof SyntaxError, false);
        return true;
      });
    },
  );
});

test("an SSE response split across one event's data lines folds and resolves", async () => {
  await withConnector(
    (id) => sse('data: {"jsonrpc":"2.0",\ndata: "id":' + JSON.stringify(id) + ',\ndata: "result":{"protocolVersion":"2025-06-18"}}\n\n'),
    async (c) => {
      const check = await testConnector(c);
      assert.equal(check.initialized, true);
      assert.deepEqual(check.tools, ["whoami"]);
    },
  );
});

test("an SSE notification before the response is passed over for the response event", async () => {
  await withConnector(
    (id) => sse('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\ndata: ' + initResult(id) + "\n\n"),
    async (c) => {
      const check = await testConnector(c);
      assert.equal(check.initialized, true);
      assert.equal(check.protocolVersion, "2025-06-18");
    },
  );
});

test("a garbled SSE event before a valid response is passed over, and the response resolves", async () => {
  await withConnector(
    (id) => sse('data: {"jsonrpc":"2.0","id": BROKEN\n\ndata: ' + initResult(id) + "\n\n"),
    async (c) => {
      const check = await testConnector(c);
      assert.equal(check.initialized, true);
    },
  );
});

test("an SSE stream with no data payload keeps the standing no-event refusal", async () => {
  await withConnector(
    () => sse(": heartbeat\n\nevent: ping\n\n"),
    async (c) => {
      await assert.rejects(testConnector(c), /no JSON-RPC event/);
    },
  );
});

test("an SSE stream carrying only a notification still dies on the standing ID mismatch", async () => {
  await withConnector(
    () => sse('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n'),
    async (c) => {
      await assert.rejects(testConnector(c), /ID mismatch/);
    },
  );
});

test("a plain body that parses to a non-object keeps the standing Invalid MCP response refusal", async () => {
  await withConnector(
    () => plain("5"),
    async (c) => {
      await assert.rejects(testConnector(c), /Invalid MCP response/);
    },
  );
});
