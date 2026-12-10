import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addConnector, assertConnectorId, connectors, getConnector, updateConnector, type Connector } from "./connectors.js";
import { openDatabase } from "./sqlite.js";

// Connector id grading (gap found 2026-12-08, hourly
// run 22:04 EST, proven in that run's research):
// rowToConnector cast each stored row's JSON straight
// to Connector, so id rode the fold ungraded beside
// the allowedTools, enabled, credential, name, and url
// grades while id IS the connector's key (the store's
// primary key; getConnector, updateConnector, and
// removeConnector address a connector by it; connector
// pins resolve through it). Beside one clean control,
// a connector stored with id 42, "", "   ", " padded",
// "padded ", null, true, {}, [], or absent read back
// raw through connectors() AND getConnector unnamed.
// The writers' only stored shape is a real key
// (addConnector and addConnectorVault stamp a
// randomUUID, updateConnector forces the current id,
// the legacy migration imports only a non-empty
// string id). The readers now grade every record they
// return (a string that is its own trim and at least
// one character passes; shape only, never a value),
// after both doors' store-touch try closes, so a
// shape failure ledgers no connector-failed line of
// its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-connector-id-shape-"));
}

function connectorRow(over: Record<string, unknown> = {}): Connector {
  return {
    id: "k1", name: "Shape Conn", url: "https://mcp.secondshiftos.com/mcp/v1",
    tokenEnv: "SAM_MCP_TOKEN_SHAPE", enabled: true,
    allowedTools: ["stack_health"], ...over,
  } as Connector;
}

/** Rewrite the stored data id of the scratch root's
 *  one connector through raw SQL, the shape a
 *  pre-grade record or a hand edit leaves. The row's
 *  id column (the lookup key) stays the real key,
 *  exactly as a hand edit of the data column leaves
 *  it. */
function rewriteId(root: string, id: unknown): void {
  const db = openDatabase(join(root, ".sam", "connectors.db"));
  try {
    const row = db.prepare("SELECT id, data FROM connectors").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (id === undefined) delete rec.id; else rec.id = id;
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

test("connector-id-shape: the grade dies named on every misshapen id", () => {
  for (const bad of [42, "", "   ", " padded", "padded ", null, undefined, true, {}, []]) {
    assert.throws(
      () => assertConnectorId(connectorRow({ id: bad })),
      /Connector id is not a valid connector id/,
    );
  }
  const absent = connectorRow();
  delete (absent as Record<string, unknown>).id;
  assert.throws(() => assertConnectorId(absent), /Connector id is not a valid connector id/);
  for (const good of ["k1", "f59e483a-6690-499c-a013-c0427cf2e5fb", "a"]) {
    assert.doesNotThrow(() => assertConnectorId(connectorRow({ id: good })));
  }
});

test("connector-id-shape: the grade's error never carries the stored id value", () => {
  assert.throws(
    () => assertConnectorId(connectorRow({ id: " padded-secret-id " })),
    (error: unknown) => error instanceof Error && error.message === "Connector id is not a valid connector id" && !error.message.includes("padded-secret-id"),
  );
  assert.throws(
    () => assertConnectorId(connectorRow({ id: 424242 })),
    (error: unknown) => error instanceof Error && !error.message.includes("424242"),
  );
});

test("connector-id-shape: misshapen rows die named at both read doors and ledger no connector-failed line of their own", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      for (const bad of [42, "", "   ", " padded", null, undefined, {}]) {
        rewriteId(root, bad);
        assert.throws(() => connectors(root), /Connector id is not a valid connector id/);
        assert.throws(() => getConnector(root, connector.id), /Connector id is not a valid connector id/);
      }
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-id-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      rewriteId(root, 42);
      assert.throws(() => updateConnector(root, connector.id, { allowedTools: ["whoami"] }), /Connector id is not a valid connector id/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
      rewriteId(root, connector.id);
      const after = getConnector(root, connector.id);
      assert.equal(after.id, connector.id);
      assert.deepEqual(after.allowedTools, [...connector.allowedTools]);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-id-shape: a well-shaped stored id for a different row keeps its standing read (shape, not registry membership)", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      rewriteId(root, "some-other-key");
      assert.equal(connectors(root)[0]?.id, "some-other-key");
      assert.equal(getConnector(root, connector.id)?.id, "some-other-key");
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-id-shape: clean connectors read back exactly and an absent store still reads empty", () => {
  const root = scratch();
  try {
    withHosts(() => {
      assert.deepEqual(connectors(root), []);
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      assert.equal(getConnector(root, connector.id)?.id, connector.id);
      assert.equal(connectors(root)[0]?.id, connector.id);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
