import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addConnector, assertConnectorAllowedTools, connectors, getConnector, readOnlyTools, updateConnector, type Connector } from "./connectors.js";
import { openDatabase } from "./sqlite.js";

// Connector allowed-tools grading (gap found 2026-12-06,
// hourly run 23:04 EST, proven in that run's research):
// rowToConnector cast each stored row's JSON straight to
// Connector, so allowedTools rode the fold ungraded while
// allowedTools IS the per-connector tool allowlist every
// MCP call is authorized against. Beside one clean
// control, a connector stored with allowedTools
// "stack_healthpaper_setups" (a bare string) read back
// raw and includes() became substring matching
// (includes("paper_setups") read true, .length read 24
// characters); ["stack_health", 42] read the number raw;
// 42, null, and an absent allowedTools died as raw
// TypeErrors at the consumers. The readers now grade
// every record they return (an array of non-empty
// strings passes; shape only, never a value), after both
// doors' store-touch try closes, so a shape failure
// ledgers no connector-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-connector-allowedtools-shape-"));
}

function connectorRow(over: Record<string, unknown> = {}): Connector {
  return {
    id: "k1", name: "Shape Conn", url: "https://mcp.secondshiftos.com/mcp/v1",
    tokenEnv: "SAM_MCP_TOKEN_SHAPE", enabled: true,
    allowedTools: ["stack_health"], ...over,
  } as Connector;
}

/** Rewrite the stored allowedTools of the scratch root's
 *  one connector through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteTools(root: string, allowedTools: unknown): void {
  const db = openDatabase(join(root, ".sam", "connectors.db"));
  try {
    const row = db.prepare("SELECT id, data FROM connectors").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (allowedTools === undefined) delete rec.allowedTools; else rec.allowedTools = allowedTools;
    db.prepare("UPDATE connectors SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

function withHosts<T>(fn: () => T): T {
  const before = process.env.SAM_MCP_ALLOWED_HOSTS;
  process.env.SAM_MCP_ALLOWED_HOSTS = "mcp.secondshiftos.com";
  try { return fn(); } finally {
    if (before === undefined) delete process.env.SAM_MCP_ALLOWED_HOSTS; else process.env.SAM_MCP_ALLOWED_HOSTS = before;
  }
}

test("connector-allowedtools-shape: the grade dies named on every misshapen tool list", () => {
  for (const bad of ["stack_healthpaper_setups", "", 42, 0, null, undefined, ["stack_health", 42], [""], [null], [{}], { 0: "stack_health" }]) {
    assert.throws(
      () => assertConnectorAllowedTools(connectorRow({ allowedTools: bad })),
      /Connector allowed tools is not a valid tool list/,
    );
  }
  for (const good of [[], ["stack_health"], [...readOnlyTools], ["whoami", "whoami"], ["not_a_known_tool"]]) {
    assert.doesNotThrow(() => assertConnectorAllowedTools(connectorRow({ allowedTools: good })));
  }
});

test("connector-allowedtools-shape: the grade's error never carries a stored tool name", () => {
  assert.throws(
    () => assertConnectorAllowedTools(connectorRow({ allowedTools: "supersecrettoolstring" })),
    (error: unknown) => error instanceof Error && !error.message.includes("supersecrettoolstring"),
  );
  assert.throws(
    () => assertConnectorAllowedTools(connectorRow({ allowedTools: ["hidden_tool_name", 42] })),
    (error: unknown) => error instanceof Error && !error.message.includes("hidden_tool_name"),
  );
});

test("connector-allowedtools-shape: misshapen rows die named at both read doors and ledger no connector-failed line of their own", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      for (const bad of ["stack_healthpaper_setups", ["stack_health", 42], 42, null, undefined]) {
        rewriteTools(root, bad);
        assert.throws(() => connectors(root), /Connector allowed tools is not a valid tool list/);
        assert.throws(() => getConnector(root, connector.id), /Connector allowed tools is not a valid tool list/);
      }
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-allowedtools-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      rewriteTools(root, "stack_healthpaper_setups");
      assert.throws(() => updateConnector(root, connector.id, { enabled: false }), /Connector allowed tools is not a valid tool list/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
      rewriteTools(root, ["stack_health"]);
      const after = getConnector(root, connector.id);
      assert.equal(after.enabled, true);
      assert.deepEqual(after.allowedTools, ["stack_health"]);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-allowedtools-shape: the clean control and the empty list still read exactly", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      const read = connectors(root);
      assert.equal(read.length, 1);
      assert.deepEqual(read[0]?.allowedTools, [...readOnlyTools]);
      assert.equal(getConnector(root, connector.id).allowedTools.includes("stack_health"), true);
      rewriteTools(root, []);
      assert.deepEqual(connectors(root)[0]?.allowedTools, []);
      assert.equal(getConnector(root, connector.id).allowedTools.length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
