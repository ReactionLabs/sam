import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addConnector, assertConnectorEnabled, connectors, getConnector, updateConnector, type Connector } from "./connectors.js";
import { openDatabase } from "./sqlite.js";

// Connector enabled grading (gap found 2026-12-07,
// hourly run 00:04 EST, proven in that run's research):
// rowToConnector cast each stored row's JSON straight to
// Connector, so enabled rode the fold ungraded while
// enabled IS the connector on/off switch and every
// consumer reads it by truthiness. Beside one clean
// control, a connector stored with enabled "false" and
// with enabled 42 read back raw through connectors()
// and getConnector() returned the record as enabled in
// both cases; 0, null, and an absent enabled read back
// raw unnamed. The readers now grade every record they
// return (a real boolean passes, true and false both
// standing reads; shape only, never a value), after
// both doors' store-touch try closes, so a shape
// failure ledgers no connector-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-connector-enabled-shape-"));
}

function connectorRow(over: Record<string, unknown> = {}): Connector {
  return {
    id: "k1", name: "Shape Conn", url: "https://mcp.secondshiftos.com/mcp/v1",
    tokenEnv: "SAM_MCP_TOKEN_SHAPE", enabled: true,
    allowedTools: ["stack_health"], ...over,
  } as Connector;
}

/** Rewrite the stored enabled of the scratch root's one
 *  connector through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteEnabled(root: string, enabled: unknown): void {
  const db = openDatabase(join(root, ".sam", "connectors.db"));
  try {
    const row = db.prepare("SELECT id, data FROM connectors").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (enabled === undefined) delete rec.enabled; else rec.enabled = enabled;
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

test("connector-enabled-shape: the grade dies named on every misshapen flag", () => {
  for (const bad of ["false", "true", "", 42, 1, 0, null, undefined, {}, [], ["true"]]) {
    assert.throws(
      () => assertConnectorEnabled(connectorRow({ enabled: bad })),
      /Connector enabled is not a boolean/,
    );
  }
  for (const good of [true, false]) {
    assert.doesNotThrow(() => assertConnectorEnabled(connectorRow({ enabled: good })));
  }
});

test("connector-enabled-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertConnectorEnabled(connectorRow({ enabled: "false" })),
    (error: unknown) => error instanceof Error && error.message === "Connector enabled is not a boolean",
  );
});

test("connector-enabled-shape: misshapen rows die named at both read doors and ledger no connector-failed line of their own", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      for (const bad of ["false", 42, 0, null, undefined]) {
        rewriteEnabled(root, bad);
        assert.throws(() => connectors(root), /Connector enabled is not a boolean/);
        assert.throws(() => getConnector(root, connector.id), /Connector enabled is not a boolean/);
      }
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-enabled-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      rewriteEnabled(root, "false");
      assert.throws(() => updateConnector(root, connector.id, { allowedTools: ["whoami"] }), /Connector enabled is not a boolean/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
      rewriteEnabled(root, true);
      const after = getConnector(root, connector.id);
      assert.equal(after.enabled, true);
      assert.deepEqual(after.allowedTools, [...connector.allowedTools]);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-enabled-shape: the clean control and a real false still read exactly", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      assert.equal(connectors(root)[0]?.enabled, true);
      assert.equal(getConnector(root, connector.id).enabled, true);
      rewriteEnabled(root, false);
      assert.equal(connectors(root)[0]?.enabled, false);
      assert.throws(() => getConnector(root, connector.id), /Connector not found or disabled/);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
