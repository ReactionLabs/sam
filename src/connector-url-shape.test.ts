import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addConnector, assertConnectorUrl, connectors, getConnector, updateConnector, type Connector } from "./connectors.js";
import { openDatabase } from "./sqlite.js";

// Connector url grading (gap found 2026-12-07, hourly
// run 03:04 EST, proven in that run's research):
// rowToConnector cast each stored row's JSON straight
// to Connector, so url rode the fold ungraded while url
// IS the connector's endpoint (exchange fetches it with
// the resolved credential in the Authorization header;
// the registry read serves it raw to the status
// payload, the CLI, self-audit, stack watch's pick, and
// spawn validation). The call seams re-run allowedUrl,
// so a misshapen string died there on named errors, but
// the registry read never graded and a non-string or
// unparseable url died at the call seam on a raw
// TypeError. Beside one clean control, url 42, "",
// "not a url", null, and an absent url read back raw;
// a url carrying embedded credentials and one carrying
// a query token read back raw; a non-loopback http url
// and an https url with an explicit port read back raw.
// The readers now grade every record they return
// through assertConnectorUrl beside the standing grades
// (the writers' structural shape only: parses, no
// username / password / hash / search, loopback http
// with an explicit port or any other host on https
// with no port; the env / pair allowlist membership is
// an environment fact, not a shape, and is not graded),
// after both doors' store-touch try closes, so a shape
// failure ledgers no connector-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-connector-url-shape-"));
}

function connectorRow(over: Record<string, unknown> = {}): Connector {
  return {
    id: "k1", name: "Shape Conn", url: "https://mcp.secondshiftos.com/mcp/v1",
    tokenEnv: "SAM_MCP_TOKEN_SHAPE", enabled: true,
    allowedTools: ["stack_health"], ...over,
  } as Connector;
}

/** Rewrite the stored url of the scratch root's one
 *  connector through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteUrl(root: string, patch: Record<string, unknown>, del: string[] = []): void {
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

test("connector-url-shape: the grade dies named on every misshapen url", () => {
  for (const bad of [
    { url: 42 },
    { url: "" },
    { url: "not a url" },
    { url: "mcp.secondshiftos.com/mcp" },
    { url: "https://user:secretpass@mcp.secondshiftos.com/mcp" },
    { url: "https://:secretpass@mcp.secondshiftos.com/mcp" },
    { url: "https://mcp.secondshiftos.com/mcp?token=abc" },
    { url: "https://mcp.secondshiftos.com/mcp#frag" },
    { url: "http://mcp.secondshiftos.com/mcp" },
    { url: "https://mcp.secondshiftos.com:8443/mcp" },
    { url: "http://127.0.0.1/mcp" },
    { url: "https://127.0.0.1:8443/mcp" },
    { url: "ftp://mcp.secondshiftos.com/mcp" },
    { url: null },
    { url: undefined },
    { url: {} },
    { url: ["https://mcp.secondshiftos.com/mcp"] },
  ]) {
    assert.throws(
      () => assertConnectorUrl(connectorRow(bad)),
      /Connector url is not a valid MCP endpoint URL/,
      JSON.stringify(bad),
    );
  }
  const absent = connectorRow();
  delete (absent as Record<string, unknown>).url;
  assert.throws(() => assertConnectorUrl(absent), /Connector url is not a valid MCP endpoint URL/);
});

test("connector-url-shape: the writers' own shapes pass", () => {
  for (const good of [
    { url: "https://mcp.secondshiftos.com/mcp/v1" },
    { url: "https://mcp.secondshiftos.com" },
    { url: "https://example.com/mcp" },
    { url: "http://127.0.0.1:8791/mcp" },
    { url: "http://localhost:3000/" },
  ]) {
    assert.doesNotThrow(() => assertConnectorUrl(connectorRow(good)), JSON.stringify(good));
  }
});

test("connector-url-shape: the grade's error never carries the stored value", () => {
  for (const bad of [{ url: "https://user:secretpass@mcp.secondshiftos.com/mcp" }, { url: 42 }]) {
    assert.throws(
      () => assertConnectorUrl(connectorRow(bad)),
      (error: unknown) => error instanceof Error && error.message === "Connector url is not a valid MCP endpoint URL" && !error.message.includes("secretpass"),
    );
  }
});

test("connector-url-shape: a structurally sound url on an unallowlisted host still passes the grade and keeps its call-time refusal", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      rewriteUrl(root, { url: "https://example.com/mcp" });
      assert.equal(connectors(root)[0]?.url, "https://example.com/mcp");
      assert.throws(() => getConnector(root, connector.id), /MCP host not allowlisted/);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-url-shape: misshapen rows die named at both read doors and ledger no connector-failed line of their own", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      const cases: Array<[Record<string, unknown>, string[]]> = [
        [{ url: 42 }, []],
        [{ url: "" }, []],
        [{ url: "not a url" }, []],
        [{ url: "https://user:secretpass@mcp.secondshiftos.com/mcp" }, []],
        [{ url: "http://mcp.secondshiftos.com/mcp" }, []],
        [{ url: null }, []],
        [{}, ["url"]],
      ];
      for (const [patch, del] of cases) {
        rewriteUrl(root, { url: "https://mcp.secondshiftos.com/mcp/v1" });
        rewriteUrl(root, patch, del);
        assert.throws(() => connectors(root), /Connector url is not a valid MCP endpoint URL/);
        assert.throws(() => getConnector(root, connector.id), /Connector url is not a valid MCP endpoint URL/);
      }
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-url-shape: a write against a misshapen record fails at its read and changes nothing", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      rewriteUrl(root, { url: 42 });
      assert.throws(() => updateConnector(root, connector.id, { allowedTools: ["whoami"] }), /Connector url is not a valid MCP endpoint URL/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" }).length, 0);
      rewriteUrl(root, { url: "https://mcp.secondshiftos.com/mcp/v1" });
      const after = getConnector(root, connector.id);
      assert.equal(after.url, "https://mcp.secondshiftos.com/mcp/v1");
      assert.deepEqual(after.allowedTools, [...connector.allowedTools]);
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("connector-url-shape: the clean control still reads exactly", () => {
  const root = scratch();
  try {
    withHosts(() => {
      const connector = addConnector(root, "Shape Conn", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_SHAPE");
      assert.equal(connectors(root)[0]?.url, "https://mcp.secondshiftos.com/mcp/v1");
      assert.equal(getConnector(root, connector.id).url, "https://mcp.secondshiftos.com/mcp/v1");
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
