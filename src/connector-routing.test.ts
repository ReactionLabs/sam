import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addConnector, updateConnector } from "./connectors.js";
import { setProfileConnectorPins, type ProfileConnectorPin } from "./profile-pins.js";
import { callRoutedConnectorTool, resolveConnectorForTool } from "./connector-routing.js";

// Two mock MCP servers behind one fetch stub, told apart by
// their bearer tokens. Alpha is healthy; Beta's tools/call
// dies at the transport layer, which is the health case.
function mockFetch(seen: string[]) {
  return async (_input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    const request = JSON.parse(String(init?.body)) as { id?: string; method: string; params?: { name?: string } };
    const auth = init?.headers?.Authorization ?? "";
    seen.push(auth + " " + request.method);
    if (request.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (auth === "Bearer beta-token" && request.method === "tools/call") throw new Error("fetch failed");
    const result = request.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "1" } }
      : request.method === "tools/list"
        ? { tools: [{ name: "whoami" }, { name: "list_leads" }] }
        : { content: [{ type: "text", text: auth === "Bearer beta-token" ? "beta tenant" : "alpha tenant" }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Mcp-Session-Id": "s-" + auth },
    });
  };
}

test("routing: ambiguity refuses named, a named connector routes, a failing connector degrades alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-routing-"));
  const originalFetch = globalThis.fetch;
  const oldHosts = process.env.SAM_MCP_ALLOWED_HOSTS;
  const oldAlpha = process.env.SAM_MCP_TOKEN_ALPHA;
  const oldBeta = process.env.SAM_MCP_TOKEN_BETA;
  const seen: string[] = [];
  try {
    process.env.SAM_MCP_ALLOWED_HOSTS = "mcp.secondshiftos.com,api.example.com";
    process.env.SAM_MCP_TOKEN_ALPHA = "alpha-token";
    process.env.SAM_MCP_TOKEN_BETA = "beta-token";
    const alpha = addConnector(root, "Alpha", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_ALPHA");
    const beta = addConnector(root, "Beta", "https://api.example.com/mcp", "SAM_MCP_TOKEN_BETA");
    updateConnector(root, alpha.id, { allowedTools: ["whoami", "list_leads"] });
    updateConnector(root, beta.id, { allowedTools: ["whoami", "list_leads"] });
    const pins: ProfileConnectorPin[] = [
      { connectorId: alpha.id, allowedTools: ["whoami", "list_leads"], enabled: true },
      { connectorId: beta.id, allowedTools: ["whoami", "list_leads"], enabled: true },
    ];
    setProfileConnectorPins(root, "researcher", pins);
    globalThis.fetch = mockFetch(seen) as typeof fetch;

    // Both pins offer whoami: an unnamed call refuses, naming both.
    assert.throws(() => resolveConnectorForTool(root, pins, { tool: "whoami" }), /more than one pinned connector \(Alpha, Beta\); name the connector/);
    const ambiguous = await callRoutedConnectorTool(root, pins, "whoami", {});
    assert.equal(ambiguous.ok, false);

    // A named call routes to exactly that connector.
    const named = await callRoutedConnectorTool(root, pins, "whoami", {}, "Alpha");
    assert.equal(named.ok, true);
    if (named.ok) assert.match(JSON.stringify(named.result), /alpha tenant/);

    // Beta's transport dies: the call degrades to a named
    // refusal for Beta only, and Alpha still answers after it.
    const degraded = await callRoutedConnectorTool(root, pins, "list_leads", {}, "Beta");
    assert.equal(degraded.ok, false);
    if (!degraded.ok) {
      assert.equal(degraded.connector, "Beta");
      assert.match(degraded.error, /Connector "Beta" unavailable for tool "list_leads"/);
    }
    const after = await callRoutedConnectorTool(root, pins, "list_leads", {}, "Alpha");
    assert.equal(after.ok, true);

    // A tool no pin offers, and a connector that is not pinned.
    const noTool = await callRoutedConnectorTool(root, pins, "stack_health", {});
    assert.equal(noTool.ok, false);
    if (!noTool.ok) assert.match(noTool.error, /No pinned connector offers tool "stack_health"/);
    const notPinned = await callRoutedConnectorTool(root, pins, "whoami", {}, "Gamma");
    assert.equal(notPinned.ok, false);
    if (!notPinned.ok) assert.match(notPinned.error, /not an enabled pin for this profile/);

    // A narrowed pin ceiling binds even when the connector allows more.
    const narrowed: ProfileConnectorPin[] = [
      { connectorId: alpha.id, allowedTools: ["whoami"], enabled: true },
    ];
    const ceiling = await callRoutedConnectorTool(root, narrowed, "list_leads", {}, "Alpha");
    assert.equal(ceiling.ok, false);
    if (!ceiling.ok) assert.match(ceiling.error, /not approved on connector "Alpha"/);
  } finally {
    globalThis.fetch = originalFetch;
    if (oldHosts === undefined) delete process.env.SAM_MCP_ALLOWED_HOSTS; else process.env.SAM_MCP_ALLOWED_HOSTS = oldHosts;
    if (oldAlpha === undefined) delete process.env.SAM_MCP_TOKEN_ALPHA; else process.env.SAM_MCP_TOKEN_ALPHA = oldAlpha;
    if (oldBeta === undefined) delete process.env.SAM_MCP_TOKEN_BETA; else process.env.SAM_MCP_TOKEN_BETA = oldBeta;
    rmSync(root, { recursive: true, force: true });
  }
});
