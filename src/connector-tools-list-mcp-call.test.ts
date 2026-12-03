import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addConnector, mcpCall, type Connector } from "./connectors.js";

// The MCP tools/list grading landed at the 14:04 run only
// inside testConnector's own exchange; mcpCall - the
// generic door - returned its own tools/list result
// exactly as the envelope carried it, so a null, array,
// or bare-string result, a result with no tools field, a
// non-array tools field, a null entry, and an entry with
// a numeric name all resolved untouched through
// mcpCall("tools/list"). These tests pin the one named
// grading error for every misshapen shape on THIS door,
// with the legitimate shapes (a good listing returned as
// carried, an empty tools array) unmoved.

async function withListing(listResult: unknown, run: (c: Connector) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "sam-mcp-list-call-"));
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
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: listResult }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    await run(c);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldKey === undefined) delete process.env.SAM_MCP_TOKEN_TEST; else process.env.SAM_MCP_TOKEN_TEST = oldKey;
    if (oldHosts === undefined) delete process.env.SAM_MCP_ALLOWED_HOSTS; else process.env.SAM_MCP_ALLOWED_HOSTS = oldHosts;
    rmSync(root, { recursive: true, force: true });
  }
}

async function assertInvalid(listResult: unknown): Promise<void> {
  await withListing(listResult, async (c) => {
    await assert.rejects(mcpCall(c, "tools/list"), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.equal(e.message, "MCP server returned an invalid tools/list response");
      assert.equal(e instanceof TypeError, false);
      return true;
    });
  });
}

test("a null tools/list result dies on the named error through mcpCall, not a resolved null", async () => {
  await assertInvalid(null);
});

test("an array tools/list result dies on the named error through mcpCall", async () => {
  await assertInvalid([]);
});

test("a bare-string tools/list result dies on the named error through mcpCall", async () => {
  await assertInvalid("oops");
});

test("a tools/list result with no tools field dies on the named error through mcpCall", async () => {
  await assertInvalid({});
});

test("a non-array tools field dies on the named error through mcpCall", async () => {
  await assertInvalid({ tools: "whoami" });
});

test("a null entry in the tools array dies on the named error through mcpCall, not a raw TypeError", async () => {
  await assertInvalid({ tools: [null] });
});

test("an entry whose name is not a string dies on the named error through mcpCall instead of vanishing", async () => {
  await assertInvalid({ tools: [{ name: 42 }] });
});

test("an entry whose name is empty dies on the named error through mcpCall", async () => {
  await assertInvalid({ tools: [{ name: "" }] });
});

test("a good listing still returns exactly as carried through mcpCall", async () => {
  const listing = { tools: [{ name: "whoami", description: "identity" }, { name: "stack_health" }] };
  await withListing(listing, async (c) => {
    const out = await mcpCall(c, "tools/list");
    assert.deepEqual(out, listing);
  });
});

test("an empty tools array still reads as a server with no tools through mcpCall", async () => {
  await withListing({ tools: [] }, async (c) => {
    const out = await mcpCall(c, "tools/list");
    assert.deepEqual(out, { tools: [] });
  });
});
