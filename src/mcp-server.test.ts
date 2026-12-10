import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMcpServer } from "./mcp-server.js";
import {
  createMcpServerGrant,
  findMcpServerGrantByToken,
  listMcpServerGrants,
  setMcpServerGrantEnabled,
} from "./mcp-server-grants.js";
import { listActions } from "./actions.js";
import { MemoryStore } from "./memory.js";

// The #109 proof loop, end to end over real HTTP against the
// built server in a scratch workspace, with an MCP-shaped
// client: unauthenticated refused, read-only client reads,
// read-only client refused on mutation, granted client
// completes one gated action (proposal created, not
// executed).
interface RpcReply { status: number; body: { result?: { content?: Array<{ text: string }>; isError?: boolean; tools?: Array<{ name: string }> }; error?: { message: string } } }

async function rpc(port: number, token: string | null, method: string, params?: Record<string, unknown>, id: number | string = 1): Promise<RpcReply> {
  const response = await fetch("http://127.0.0.1:" + port + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as RpcReply["body"] : {} };
}

function resultText(reply: RpcReply): string {
  return reply.body.result?.content?.[0]?.text ?? "";
}

test("SAM MCP server: auth per request, read-only arrival, gated mutation for granted clients", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-mcp-server-"));
  const handle = await startMcpServer(root, { port: 0 });
  try {
    // Seed one memory record the scoped profile may recall.
    const mem = new MemoryStore(join(root, ".sam", "missions.db"));
    try { mem.add({ kind: "observation", content: "The quarterly report is due on Friday.", source: "test seed" }); } finally { mem.close(); }

    const reader = createMcpServerGrant(root, { name: "Reader Client", profile: "sam" });
    const actor = createMcpServerGrant(root, {
      name: "Actor Client",
      profile: "sam",
      tools: ["sam_status", "sam_memory_recall", "sam_scorecard", "sam_propose_action", "sam_memory_write"],
    });

    // A new connection arrives read-only by default.
    assert.deepEqual(reader.grant.tools, ["sam_status", "sam_memory_recall", "sam_scorecard"]);
    // Only the hash is stored: the raw token appears nowhere in the store file.
    const dbBytes = readFileSync(join(root, ".sam", "mcp-server.db"), "utf8");
    assert.equal(dbBytes.includes(reader.token), false);
    assert.equal(dbBytes.includes(actor.token), false);
    assert.equal(findMcpServerGrantByToken(root, reader.token)?.name, "Reader Client");
    assert.equal(findMcpServerGrantByToken(root, "deadbeef".repeat(8)), null);

    // Unauthenticated and wrong-token requests are refused,
    // initialize included - no localhost free pass.
    const noAuth = await rpc(handle.port, null, "initialize", {});
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.body.error?.message ?? "", /Unauthorized/);
    const badAuth = await rpc(handle.port, "wrong-token", "tools/list", {});
    assert.equal(badAuth.status, 401);

    // The read-only client initializes, lists exactly its
    // granted (read-only) tools, and calls them.
    const init = await rpc(handle.port, reader.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "proof", version: "1" } });
    assert.equal(init.status, 200);
    const listed = await rpc(handle.port, reader.token, "tools/list", {});
    assert.deepEqual((listed.body.result?.tools ?? []).map((t) => t.name), ["sam_status", "sam_memory_recall", "sam_scorecard"]);
    const status = await rpc(handle.port, reader.token, "tools/call", { name: "sam_status", arguments: {} });
    assert.match(resultText(status), /"profile": "sam"/);
    const recall = await rpc(handle.port, reader.token, "tools/call", { name: "sam_memory_recall", arguments: { query: "quarterly report" } });
    assert.match(resultText(recall), /quarterly report is due on Friday/);
    const scorecard = await rpc(handle.port, reader.token, "tools/call", { name: "sam_scorecard", arguments: {} });
    assert.equal(scorecard.body.result?.isError, undefined);

    // The read-only client attempting a mutating tool is
    // refused, named - and no proposal is created.
    const refused = await rpc(handle.port, reader.token, "tools/call", { name: "sam_propose_action", arguments: { kind: "note", title: "Nope", detail: "should not land" } });
    assert.equal(refused.body.result?.isError, true);
    assert.match(resultText(refused), /not granted to this client/);
    assert.equal(listActions(root).length, 0);

    // The granted client completes one gated action: a
    // proposal is created on the action gate and sits
    // pending - created, not executed.
    const proposed = await rpc(handle.port, actor.token, "tools/call", { name: "sam_propose_action", arguments: { kind: "note", title: "File the quarterly summary", detail: "Summarize the quarter and file it." } });
    assert.equal(proposed.body.result?.isError, undefined);
    assert.match(resultText(proposed), /"status": "pending"/);
    const actions = listActions(root);
    assert.equal(actions.length, 1);
    assert.equal(actions[0]!.status, "pending");
    assert.equal(actions[0]!.actor, "sam");
    assert.equal(actions[0]!.kind, "note");

    // sam_memory_write rides the same gate.
    const wrote = await rpc(handle.port, actor.token, "tools/call", { name: "sam_memory_write", arguments: { content: "Remember the Friday deadline." } });
    assert.equal(wrote.body.result?.isError, undefined);
    assert.equal(listActions(root).filter((a) => a.status === "pending").length, 2);

    // pair and spawn never become server-callable, even for
    // a granted client.
    for (const kind of ["pair", "spawn"]) {
      const never = await rpc(handle.port, actor.token, "tools/call", { name: "sam_propose_action", arguments: { kind, title: "x", detail: "{}" } });
      assert.equal(never.body.result?.isError, true);
      assert.match(resultText(never), /never server-callable/);
    }
    assert.equal(listActions(root).length, 2);

    // A revoked grant's token dies immediately.
    setMcpServerGrantEnabled(root, "Reader Client", false);
    const revoked = await rpc(handle.port, reader.token, "tools/list", {});
    assert.equal(revoked.status, 401);
    assert.equal(listMcpServerGrants(root).length, 2);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("SAM MCP server: rate cap and body cap bind per grant", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-mcp-caps-"));
  const handle = await startMcpServer(root, { port: 0 });
  try {
    const { token } = createMcpServerGrant(root, { name: "Caps Client", profile: "sam" });
    let lastStatus = 0;
    for (let i = 0; i < 61; i++) {
      const reply = await rpc(handle.port, token, "ping", {}, i + 1);
      lastStatus = reply.status;
    }
    assert.equal(lastStatus, 429);
    const bigGrant = createMcpServerGrant(root, { name: "Big Client", profile: "sam" });
    const big = await fetch("http://127.0.0.1:" + handle.port + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + bigGrant.token },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "sam_status", arguments: { pad: "x".repeat(200000) } } }),
    }).catch(() => null);
    // The body cap answers 413, or the socket is cut after it;
    // either way the oversized body is never served a result.
    if (big) assert.equal(big.status, 413);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});
