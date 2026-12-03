import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addConnector, readConnectorTool, type Connector } from "./connectors.js";

// The MCP tools/call reader (readConnectorTool / mcpCall)
// used to return the result exactly as the envelope
// carried it: a tool's own failure flag (isError:true)
// resolved as a successful result, and a null, array, or
// bare-string result, a null content entry, and a text
// block whose text is not a string all resolved
// untouched. These tests pin the named grading errors
// for every misshapen shape and the isError failure,
// with the legitimate shapes (a good content envelope, a
// structured result object, an isError:false result)
// unmoved.

async function withCallResult(callResult: unknown, run: (c: Connector) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "sam-mcp-call-"));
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
      if (request.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-06-18" } }), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: callResult }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    await run(c);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.SAM_MCP_TOKEN_TEST; else process.env.SAM_MCP_TOKEN_TEST = oldKey;
    if (oldHosts === undefined) delete process.env.SAM_MCP_ALLOWED_HOSTS; else process.env.SAM_MCP_ALLOWED_HOSTS = oldHosts;
    rmSync(root, { recursive: true, force: true });
  }
}

async function assertInvalid(callResult: unknown): Promise<void> {
  await withCallResult(callResult, async (c) => {
    await assert.rejects(readConnectorTool(c, "whoami", {}), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.equal(e.message, "MCP server returned an invalid tools/call response");
      assert.equal(e instanceof TypeError, false);
      return true;
    });
  });
}

test("an isError tool result dies as a tool failure, not a successful result, and its text enters no message", async () => {
  await withCallResult({ content: [{ type: "text", text: "database exploded MARKER" }], isError: true }, async (c) => {
    await assert.rejects(readConnectorTool(c, "whoami", {}), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.equal(e.message, "MCP tool returned an error result");
      assert.ok(!e.message.includes("MARKER"));
      return true;
    });
  });
});

test("a null tools/call result dies on the named invalid-response error", async () => {
  await assertInvalid(null);
});

test("an array tools/call result dies on the named invalid-response error", async () => {
  await assertInvalid([1, 2]);
});

test("a bare-string tools/call result dies on the named invalid-response error", async () => {
  await assertInvalid("oops");
});

test("a non-boolean isError dies on the named invalid-response error", async () => {
  await assertInvalid({ isError: "yes" });
});

test("a non-array content field dies on the named invalid-response error", async () => {
  await assertInvalid({ content: "whoami" });
});

test("a null content entry dies on the named error, not a raw TypeError", async () => {
  await assertInvalid({ content: [null] });
});

test("a text block whose text is not a string dies on the named invalid-response error", async () => {
  await assertInvalid({ content: [{ type: "text", text: 42 }] });
});

test("a good content envelope returns exactly as before", async () => {
  const good = { content: [{ type: "text", text: "{\"ok\":true}" }] };
  await withCallResult(good, async (c) => {
    assert.deepEqual(await readConnectorTool(c, "whoami", {}), good);
  });
});

test("a structured result object returns exactly as before", async () => {
  const good = { total: 3, tables: { candidates_count: 9 } };
  await withCallResult(good, async (c) => {
    assert.deepEqual(await readConnectorTool(c, "whoami", {}), good);
  });
});

test("an isError:false result returns exactly as before", async () => {
  const good = { content: [{ type: "text", text: "fine" }], isError: false };
  await withCallResult(good, async (c) => {
    assert.deepEqual(await readConnectorTool(c, "whoami", {}), good);
  });
});

test("a non-text content block rides ungraded beyond its object shape", async () => {
  const good = { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] };
  await withCallResult(good, async (c) => {
    assert.deepEqual(await readConnectorTool(c, "whoami", {}), good);
  });
});
