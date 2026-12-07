import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addConnector } from "./connectors.js";
import { connectorChat } from "./connector-chat.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

// S4 latency: independent calls in one round run concurrently - the
// round costs the slowest call, not the sum. The proof is
// structural, not a stopwatch: the stub counts how many tool
// calls are in flight at once. Two calls in one round must be
// in flight together (max 2); a serialized round reads max 1
// and goes red. The old form asserted elapsed < 700ms against
// two 400ms calls, which flaked under load at 714ms on a round
// that had in fact overlapped - the bound priced in none of
// the round's other work and all of the box's load.
test("parallel tools: one round's independent calls run concurrently, results in call order", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-parallel-"));
  const oldFetch = globalThis.fetch, oldKey = process.env.SAM_MCP_TOKEN_TEST, oldHosts = process.env.SAM_MCP_ALLOWED_HOSTS;
  try {
    process.env.SAM_MCP_ALLOWED_HOSTS = "mcp.secondshiftos.com";
    process.env.SAM_MCP_TOKEN_TEST = "fake-key";
    addConnector(root, "Second Shift", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_TEST");
    let modelCalls = 0;
    let toolsInFlight = 0;
    let maxToolsInFlight = 0;
    const toolResultsSeen: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input), body = JSON.parse(String(init?.body));
      if (url.includes("model.example")) {
        modelCalls++;
        if (modelCalls === 1) {
          return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [
            { id: "call-1", type: "function", function: { name: "mcp_whoami", arguments: "{}" } },
            { id: "call-2", type: "function", function: { name: "mcp_stack_health", arguments: "{}" } },
          ] } }] }), { headers: { "Content-Type": "application/json" } });
        }
        for (const m of body.messages as Array<{ role: string; tool_call_id?: string; content: string }>) if (m.role === "tool") toolResultsSeen.push(m.tool_call_id + "=" + m.content);
        return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Both done." } }] }), { headers: { "Content-Type": "application/json" } });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (body.method === "tools/call") {
        toolsInFlight++;
        if (toolsInFlight > maxToolsInFlight) maxToolsInFlight = toolsInFlight;
        await new Promise(r => setTimeout(r, 400));
        toolsInFlight--;
      }
      const result = body.method === "initialize" ? { protocolVersion: "2025-06-18" } : body.method === "tools/list" ? { tools: [{ name: "whoami" }, { name: "stack_health" }] } : { content: [{ type: "text", text: "data for " + body.params.name }] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "Content-Type": "application/json" } });
    };
    const provider = new OpenAICompatibleProvider("https://model.example/v1/chat/completions", "model-test-key");
    const result = await connectorChat(root, provider, "test-model", [{ role: "user", content: "check both" }]);
    assert.equal(result, "Both done.");
    assert.equal(maxToolsInFlight, 2, "both tool calls in the round were in flight at once, not run one after the other");
    assert.equal(toolResultsSeen.length, 2);
    assert.ok(toolResultsSeen[0].startsWith("call-1="), "tool messages stay in call order");
    assert.ok(toolResultsSeen[1].startsWith("call-2="));
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.SAM_MCP_TOKEN_TEST; else process.env.SAM_MCP_TOKEN_TEST = oldKey;
    if (oldHosts === undefined) delete process.env.SAM_MCP_ALLOWED_HOSTS; else process.env.SAM_MCP_ALLOWED_HOSTS = oldHosts;
    rmSync(root, { recursive: true, force: true });
  }
});
