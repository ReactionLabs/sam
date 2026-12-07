import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addConnector, assertConnectorName, connectorPinBlocker, connectors, getConnector, updateConnector, type Connector } from "./connectors.js";
import { openDatabase } from "./sqlite.js";

// Connector name grading (gap found 2026-12-07, hourly
// run 02:04 EST, proven in that run's research):
// rowToConnector cast each stored row's JSON straight
// to Connector, so name rode the fold ungraded while
// name IS the connector's human identity and its
// name-addressing key (the duplicate check, the pin
// gate's match and fold, pairing's rebind refusal,
// stack watch's pick, and the status / CLI / self-audit
// prints all ride it). Beside one clean control, name
// 42 read back raw and connectorPinBlocker died on a
// raw TypeError ((value ?? '').toLowerCase is not a
// function); name "" read back raw with a blank
// registry label; "Bad\nName!" and a 65-char name read
// back raw; null and an absent name read back raw
// unnamed. The readers now grade every record they
// return through assertConnectorName beside the
// standing grades (a string matching the writers'
// namePattern passes; shape only, never a value),
// after both doors' store-touch try closes, so a shape
// failure ledgers no connector-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-connector-name-shape-"));
}

function connectorRow(over: Record<string, unknown> = {}): Connector {
  return {
    id: "k1", name: "Shape Conn", url: "https://mcp.secondshiftos.com/mcp/v1",
    tokenEnv: "SAM_MCP_TOKEN_SHAPE", enabled: true,
    allowedTools: ["stack_health"], ...over,
  } as Connector;
}

/** Rewrite the stored name of the scratch root's one
 *  connector through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteName(root: string, patch: Record<string, unknown>, del: string[] = []): void {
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

test("connector-name-shape: the grade dies named on every misshapen name", () => {
  for (const bad of [
    { name: 42 },
    { name: "" },
    { name: "Bad\nName!" },
    { name: "Bad!Name" },
    { name: "a".repeat(65) },
    { name: null },
    { name: undefined },
    { name: {} },
    { name: ["Shape Conn"] },
    { name: "tab\tname" },
  ]) {
    assert.throws(
      () => assertConnectorName(connectorRow(bad)),
      /Connector name is not a valid connector name/,
      JSON.stringify(bad),
    );
  }
  const absent = connectorRow();
  delete (absent as Record<string, unknown>).name;
  assert.throws(() => assertConnectorName(absent), /Connector name is not a valid connector name/);
});

test("connector-name-shape: the writers' own shapes pass", () => {
  for (const good of [
    { name: "Shape Conn" },
    { name: "Nines" },
    { name: "second-shift" },
    { name: "A.B_C-1" },
    { name: "a".repeat(64) },
    { name: "x" },
  ]) {
    assert.doesNotThrow(() => assertConnectorName(connectorRow(good)), JSON.stringify(good));
  }
});

test("connector-name-shape: the grade's error never carries the stored value", () => {
  for (const bad of [{ name: "Bad\nName!" }, { name: 42 }]) {
    assert.throws(
      () => assertConnectorName(connectorRow(bad)),
      (error: unknown) => error instanceof Error && error.message === "Connector name is not a valid connector name",
    );
  }
});

test("connector-name-shape: misshapen rows die named at both read doors and ledger no connector-failed line of their own", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      const cases: Array<[Record<string, unknown>, string[]]> = [
        [{ name: 42 }, []],
        [{ name: "" }, []],
        [{ name: "Bad\nName!" }, []],
        [{ name: null }, []],
        [{}, ["name"]],
      ];
      for (const [patch, del] of cases) {
        rewriteName(root, { name: "Shape Conn" });
        rewriteName(root, patch, del);
        assert.throws(() => connectors(root), /Connector name is not a valid connector name/);
        assert.throws(() => getConnector(root, connector.id), /Connector name is not a valid connector name/);
      }
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-name-shape: the pin gate that died on the raw fold now meets the named grade instead", () => {
  const root = scratch();
  try {
    withHosts(() => {
      addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      assert.equal(connectorPinBlocker(root, "Shape Conn"), null);
      rewriteName(root, { name: 42 });
      assert.throws(() => connectorPinBlocker(root, "Shape Conn"), /Connector name is not a valid connector name/);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-name-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      rewriteName(root, { name: 42 });
      assert.throws(() => updateConnector(root, connector.id, { allowedTools: ["whoami"] }), /Connector name is not a valid connector name/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
      rewriteName(root, { name: "Shape Conn" });
      const after = getConnector(root, connector.id);
      assert.equal(after.name, "Shape Conn");
      assert.deepEqual(after.allowedTools, [...connector.allowedTools]);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-name-shape: the clean control still reads exactly", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      assert.equal(connectors(root)[0]?.name, "Shape Conn");
      assert.equal(getConnector(root, connector.id).name, "Shape Conn");
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
