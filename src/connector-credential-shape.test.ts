import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addConnector, assertConnectorCredential, connectors, getConnector, updateConnector, type Connector } from "./connectors.js";
import { openDatabase } from "./sqlite.js";

// Connector credential-source grading (gap found
// 2026-12-07, hourly run 01:04 EST, proven in that
// run's research): rowToConnector cast each stored
// row's JSON straight to Connector, so tokenEnv and
// vaultKey rode the fold ungraded while together they
// ARE the credential source the resolver reads (a
// truthy vaultKey against the vault by name, else
// process.env[tokenEnv] as the MCP credential). Beside
// one clean control, tokenEnv "PATH" read back raw and
// the resolver yielded the PATH value itself; a
// lowercase tokenEnv silently resolved to nothing;
// tokenEnv 42 and "" with no vaultKey read back raw
// unnamed; vaultKey "Bridge_Key" and 42 read back raw;
// and a record carrying both a valid vault slug and a
// valid env name read back raw with the vault silently
// winning. The readers now grade every record they
// return (exactly one source, in the writers' shapes:
// a VAULT_NAME_RE vaultKey with an empty-or-absent
// tokenEnv, or no vaultKey with an envPattern tokenEnv;
// shape only, never a value), after both doors'
// store-touch try closes, so a shape failure ledgers
// no connector-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-connector-credential-shape-"));
}

function connectorRow(over: Record<string, unknown> = {}): Connector {
  return {
    id: "k1", name: "Shape Conn", url: "https://mcp.secondshiftos.com/mcp/v1",
    tokenEnv: "SAM_MCP_TOKEN_SHAPE", enabled: true,
    allowedTools: ["stack_health"], ...over,
  } as Connector;
}

/** Rewrite the stored credential fields of the scratch
 *  root's one connector through raw SQL, the shape a
 *  pre-grade record or a hand edit leaves. */
function rewriteCredential(root: string, patch: Record<string, unknown>, del: string[] = []): void {
  const db = openDatabase(join(root, ".sam", "connectors.db"));
  try {
    const row = db.prepare("SELECT id, data FROM connectors").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    Object.assign(rec, patch);
    for (const key of del) delete rec[key];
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

test("connector-credential-shape: the grade dies named on every misshapen source", () => {
  for (const bad of [
    { tokenEnv: "PATH" },
    { tokenEnv: "OTHER_SECRET" },
    { tokenEnv: "sam_mcp_token_lower" },
    { tokenEnv: "SAM_MCP_TOKEN_" },
    { tokenEnv: "" },
    { tokenEnv: 42 },
    { tokenEnv: null },
    { tokenEnv: undefined },
    { tokenEnv: {} },
    { tokenEnv: ["SAM_MCP_TOKEN_SHAPE"] },
    { vaultKey: "Bridge_Key" },
    { vaultKey: "bridge key" },
    { vaultKey: "-bridge" },
    { vaultKey: "a".repeat(65) },
    { vaultKey: "" },
    { vaultKey: 42 },
    { vaultKey: {} },
    { vaultKey: [] },
    { vaultKey: "bridge-key" },
    { vaultKey: "bridge-key", tokenEnv: 42 },
    { vaultKey: null, tokenEnv: "" },
  ]) {
    assert.throws(
      () => assertConnectorCredential(connectorRow(bad)),
      /Connector credential source is not a valid credential source/,
      JSON.stringify(bad),
    );
  }
});

test("connector-credential-shape: the writers' own shapes pass", () => {
  for (const good of [
    { tokenEnv: "SAM_MCP_TOKEN_SHAPE" },
    { tokenEnv: "SAM_MCP_TOKEN_A1_" },
    { tokenEnv: "SAM_MCP_TOKEN_SHAPE", vaultKey: null },
    { tokenEnv: "SAM_MCP_TOKEN_SHAPE", vaultKey: undefined },
    { tokenEnv: "", vaultKey: "bridge-key" },
    { tokenEnv: "", vaultKey: "a" },
    { vaultKey: "bridge-key" },
  ]) {
    const row = connectorRow(good);
    if (!("tokenEnv" in good)) delete (row as Record<string, unknown>).tokenEnv;
    assert.doesNotThrow(() => assertConnectorCredential(row), JSON.stringify(good));
  }
});

test("connector-credential-shape: the grade's error never carries the stored value", () => {
  for (const bad of [{ tokenEnv: "PATH" }, { vaultKey: "Bridge_Key" }]) {
    assert.throws(
      () => assertConnectorCredential(connectorRow(bad)),
      (error: unknown) => error instanceof Error && error.message === "Connector credential source is not a valid credential source",
    );
  }
});

test("connector-credential-shape: misshapen rows die named at both read doors and ledger no connector-failed line of their own", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      const cases: Array<[Record<string, unknown>, string[]]> = [
        [{ tokenEnv: "PATH" }, []],
        [{ tokenEnv: 42 }, []],
        [{ tokenEnv: "" }, []],
        [{ vaultKey: "Bridge_Key", tokenEnv: "SAM_MCP_TOKEN_SHAPE" }, []],
        [{ vaultKey: "bridge-key", tokenEnv: "SAM_MCP_TOKEN_SHAPE" }, []],
        [{}, ["tokenEnv"]],
      ];
      for (const [patch, del] of cases) {
        rewriteCredential(root, { tokenEnv: "SAM_MCP_TOKEN_SHAPE" }, ["vaultKey"]);
        rewriteCredential(root, patch, del);
        assert.throws(() => connectors(root), /Connector credential source is not a valid credential source/);
        assert.throws(() => getConnector(root, connector.id), /Connector credential source is not a valid credential source/);
      }
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-credential-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      rewriteCredential(root, { tokenEnv: "PATH" });
      assert.throws(() => updateConnector(root, connector.id, { allowedTools: ["whoami"] }), /Connector credential source is not a valid credential source/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
      rewriteCredential(root, { tokenEnv: "SAM_MCP_TOKEN_SHAPE" });
      const after = getConnector(root, connector.id);
      assert.equal(after.tokenEnv, "SAM_MCP_TOKEN_SHAPE");
      assert.deepEqual(after.allowedTools, [...connector.allowedTools]);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-credential-shape: the clean controls still read exactly - env source and vault source", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      assert.equal(connectors(root)[0]?.tokenEnv, "SAM_MCP_TOKEN_SHAPE");
      assert.equal(getConnector(root, connector.id).tokenEnv, "SAM_MCP_TOKEN_SHAPE");
      rewriteCredential(root, { tokenEnv: "", vaultKey: "bridge-key" });
      const vaulted = connectors(root)[0];
      assert.equal(vaulted?.tokenEnv, "");
      assert.equal(vaulted?.vaultKey, "bridge-key");
      assert.equal(getConnector(root, connector.id).vaultKey, "bridge-key");
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
