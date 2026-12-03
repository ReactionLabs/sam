import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addConnector, testConnector, type Connector } from "./connectors.js";

// The MCP tools/list reader (testConnector) used to ride the
// listing behind optional chaining and an Array.isArray guard:
// a null, array, or string result, a non-array tools field,
// and a result with no tools field all resolved as a healthy
// server offering no tools, a null entry died on a raw
// TypeError reading 'name', and an entry with a numeric name
// silently vanished into the empty list. These tests pin the
// one named grading error for every misshapen shape, with
// the legitimate shapes (a good listing with its approved
// filter, an empty tools array) unmoved.

async function withListing(listResult: unknown, run: (c: Connector) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "sam-mcp-tools-"));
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
    await assert.rejects(testConnector(c), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.equal(e.message, "MCP server returned an invalid tools/list response");
      assert.equal(e instanceof TypeError, false);
      return true;
    });
  });
}

test("a null tools/list result dies on the named invalid-listing error, not an empty registry", async () => {
  await assertInvalid(null);
});

test("an array tools/list result dies on the named invalid-listing error", async () => {
  await assertInvalid([]);
});

test("a bare-string tools/list result dies on the named invalid-listing error", async () => {
  await assertInvalid("oops");
});

test("a non-array tools field dies on the named invalid-listing error", async () => {
  await assertInvalid({ tools: "whoami" });
});

test("a tools/list result with no tools field dies on the named invalid-listing error", async () => {
  await assertInvalid({});
});

test("a null entry in the tools array dies on the named error, not a raw TypeError", async () => {
  await assertInvalid({ tools: [null] });
});

test("an entry whose name is not a string dies on the named error instead of vanishing", async () => {
  await assertInvalid({ tools: [{ name: 42 }] });
});

test("an entry whose name is empty dies on the named error", async () => {
  await assertInvalid({ tools: [{ name: "" }] });
});

test("a good listing still returns its names with the approved filter unchanged", async () => {
  await withListing({ tools: [{ name: "whoami" }, { name: "not_a_real_tool" }] }, async (c) => {
    const check = await testConnector(c);
    assert.equal(check.initialized, true);
    assert.equal(check.protocolVersion, "2025-06-18");
    assert.deepEqual(check.tools, ["whoami", "not_a_real_tool"]);
    assert.deepEqual(check.approved, ["whoami"]);
  });
});

test("an empty tools array still reads as a server with no tools", async () => {
  await withListing({ tools: [] }, async (c) => {
    const check = await testConnector(c);
    assert.deepEqual(check.tools, []);
    assert.deepEqual(check.approved, []);
  });
});
