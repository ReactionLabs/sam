import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addConnector } from "./connectors.js";
import { setProfileConnectorPins } from "./profile-pins.js";
import { ChatStore } from "./chats.js";
import { readActivity } from "./activity.js";
import { recordTurnFailure, runChatTurn } from "./agent-turn.js";

// Regression (2026-12-10): Dip's Telegram chat was archived, and
// runChatTurn resolved the chat through ChatStore.list(), which
// hides archived chats. The turn therefore ran as the default
// profile ("sam"), the chat's own profile ("dip") and its connector
// pins were never loaded, and with two credentialed connectors live
// every turn refused with "Select exactly one enabled MCP connector
// for chat" - Sam received Telegram messages and never answered,
// for weeks, while the failure note claimed a generic problem.
// A turn addressed to a chat by id must run under that chat's own
// agent binding however the chat is filed.

const ENV_KEYS = [
  "SAM_MODEL_ENDPOINT", "SAM_MODEL_API_KEY", "SAM_MODEL", "SAM_MODEL_PROVIDER",
  "SAM_MCP_ALLOWED_HOSTS", "SAM_MCP_TOKEN_ALPHA", "SAM_MCP_TOKEN_BETA",
] as const;

function setup(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "sam-archived-routing-"));
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const oldFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = oldFetch;
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(root, { recursive: true, force: true });
  });
  process.env.SAM_MODEL_ENDPOINT = "https://model.example/v1/chat/completions";
  process.env.SAM_MODEL_API_KEY = "model-test-key";
  process.env.SAM_MODEL = "stub-model";
  delete process.env.SAM_MODEL_PROVIDER;
  process.env.SAM_MCP_ALLOWED_HOSTS = "alpha.example.com,beta.example.com";
  process.env.SAM_MCP_TOKEN_ALPHA = "fake-a";
  process.env.SAM_MCP_TOKEN_BETA = "fake-b";
  const alpha = addConnector(root, "Alpha", "https://alpha.example.com/mcp", "SAM_MCP_TOKEN_ALPHA");
  const beta = addConnector(root, "Beta", "https://beta.example.com/mcp", "SAM_MCP_TOKEN_BETA");
  const store = new ChatStore(root);
  let chatId = "";
  try {
    store.createAgent("dip", "You are SAM, Dip's own SAM.");
    chatId = store.create("Telegram · dip", "dip").id;
    store.archive(chatId, true);
  } finally { store.close(); }
  setProfileConnectorPins(root, "dip", [
    { connectorId: alpha.id, allowedTools: ["whoami"], enabled: true },
    { connectorId: beta.id, allowedTools: ["whoami"], enabled: true },
  ]);
  return { root, chatId };
}

test("a turn addressed to an archived chat runs under the chat's own profile and its pins", async (t) => {
  const { root, chatId } = setup(t);
  const mcpHosts: string[] = [];
  let modelCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("model.example")) {
      modelCalls++;
      const msg = modelCalls === 1
        ? { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "mcp_alpha_whoami", arguments: "{}" } }] }
        : { role: "assistant", content: "Answering as Dip's Sam." };
      return new Response(JSON.stringify({ choices: [{ message: msg }] }), { headers: { "Content-Type": "application/json" } });
    }
    mcpHosts.push(new URL(url).hostname);
    const body = JSON.parse(String(init?.body));
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = body.method === "initialize"
      ? { protocolVersion: "2025-06-18" }
      : body.method === "tools/list"
        ? { tools: [{ name: "whoami" }, { name: "update_lead_stage" }] }
        : { content: [{ type: "text", text: "tenant-scoped identity" }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "Content-Type": "application/json" } });
  };
  const reply = await runChatTurn(root, chatId, "Who am I connected as?", { source: "telegram" });
  assert.equal(reply, "Answering as Dip's Sam.");
  // The pinned Alpha connector served the tool call: the turn
  // consulted dip's pin set instead of refusing on ambiguity.
  assert.ok(mcpHosts.length > 0 && mcpHosts.includes("alpha.example.com"));
});

test("a turn failure for an archived chat is ledgered under the chat's own profile", (t) => {
  const { root, chatId } = setup(t);
  recordTurnFailure(root, chatId, "chat", new Error("boom"));
  const lines = readActivity(root).filter((l) => l.kind === "turn-failed");
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.actor, "dip");
});
