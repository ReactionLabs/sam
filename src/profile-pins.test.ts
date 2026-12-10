import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addConnector } from "./connectors.js";
import { ChatStore } from "./chats.js";
import { openDatabase } from "./sqlite.js";
import {
  assertProfilePinSet,
  clearProfileConnectorPins,
  pinEffectiveTools,
  profileConnectorPins,
  setProfileConnectorPins,
} from "./profile-pins.js";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-pins-"));
}

function twoConnectors(root: string) {
  const before = process.env.SAM_MCP_ALLOWED_HOSTS;
  process.env.SAM_MCP_ALLOWED_HOSTS = "mcp.secondshiftos.com,api.example.com";
  try {
    const a = addConnector(root, "Alpha", "https://mcp.secondshiftos.com/mcp/v1", "SAM_MCP_TOKEN_ALPHA");
    const b = addConnector(root, "Beta", "https://api.example.com/mcp", "SAM_MCP_TOKEN_BETA");
    return { a, b };
  } finally {
    if (before === undefined) delete process.env.SAM_MCP_ALLOWED_HOSTS; else process.env.SAM_MCP_ALLOWED_HOSTS = before;
  }
}

test("legacy single pin reads as a one-element pin set with no data rewrite", () => {
  const root = scratch();
  try {
    const { a } = twoConnectors(root);
    const store = new ChatStore(root);
    try { store.createAgent("researcher", "Research things.", { connectorId: a.id }); } finally { store.close(); }
    const pins = profileConnectorPins(root, "researcher");
    assert.equal(pins.length, 1);
    assert.equal(pins[0]!.connectorId, a.id);
    assert.equal(pins[0]!.enabled, true);
    assert.equal(pins[0]!.legacy, true);
    assert.deepEqual(pins[0]!.allowedTools, [...a.allowedTools]);
    // No pin-set row was written by the read.
    const db = openDatabase(join(root, ".sam", "connectors.db"));
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='profile_connector_pins'").all();
      assert.equal(tables.length, 0);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a stored pin set governs over the legacy column, and an empty set does not fall back", () => {
  const root = scratch();
  try {
    const { a, b } = twoConnectors(root);
    const store = new ChatStore(root);
    try { store.createAgent("researcher", "Research things.", { connectorId: a.id }); } finally { store.close(); }
    setProfileConnectorPins(root, "researcher", [
      { connectorId: a.id, allowedTools: ["whoami"], enabled: true },
      { connectorId: b.id, allowedTools: ["whoami", "list_leads"], enabled: false },
    ]);
    const pins = profileConnectorPins(root, "researcher");
    assert.equal(pins.length, 2);
    assert.equal(pins[0]!.legacy, undefined);
    assert.deepEqual(pins[0]!.allowedTools, ["whoami"]);
    assert.equal(pins[1]!.enabled, false);
    clearProfileConnectorPins(root, "researcher");
    assert.deepEqual(profileConnectorPins(root, "researcher"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pin writers refuse unknown connectors and ceilings that widen past the connector", () => {
  const root = scratch();
  try {
    const { a } = twoConnectors(root);
    assert.throws(
      () => setProfileConnectorPins(root, "researcher", [{ connectorId: "123e4567-e89b-12d3-a456-426614174000", allowedTools: [], enabled: true }]),
      /Unknown connector/,
    );
    // update_lead_stage is not a read-only tool at all: the grade refuses it.
    assert.throws(
      () => setProfileConnectorPins(root, "researcher", [{ connectorId: a.id, allowedTools: ["update_lead_stage"], enabled: true }]),
      /not a valid tool list/,
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pin grades: misshapen stored sets die named at the read seam", () => {
  const root = scratch();
  try {
    const { a } = twoConnectors(root);
    setProfileConnectorPins(root, "researcher", [{ connectorId: a.id, allowedTools: ["whoami"], enabled: true }]);
    const db = openDatabase(join(root, ".sam", "connectors.db"));
    const corrupt = (data: unknown) => db.prepare("UPDATE profile_connector_pins SET data = ? WHERE profile = 'researcher'").run(JSON.stringify(data));
    try {
      corrupt([{ connectorId: a.id, allowedTools: "whoami", enabled: true }]);
      assert.throws(() => profileConnectorPins(root, "researcher"), /pin allowed tools is not a valid tool list/);
      corrupt([{ connectorId: a.id, allowedTools: ["whoami"], enabled: "true" }]);
      assert.throws(() => profileConnectorPins(root, "researcher"), /pin enabled is not a boolean/);
      corrupt([{ connectorId: "not-a-uuid", allowedTools: [], enabled: true }]);
      assert.throws(() => profileConnectorPins(root, "researcher"), /pin connector id is not a valid connector id/);
      corrupt([{ connectorId: a.id, allowedTools: [], enabled: true }, { connectorId: a.id, allowedTools: [], enabled: true }]);
      assert.throws(() => profileConnectorPins(root, "researcher"), /not a valid pin set/);
      corrupt("bare string");
      assert.throws(() => profileConnectorPins(root, "researcher"), /not a valid pin set/);
    } finally { db.close(); }
    assert.throws(() => assertProfilePinSet([{ connectorId: a.id, allowedTools: ["whoami", 42], enabled: true }]), /not a valid tool list/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pin effective tools are the intersection of pin ceiling, connector ceiling, and the read-only universe", () => {
  const root = scratch();
  try {
    const { a } = twoConnectors(root);
    const narrowed = { ...a, allowedTools: ["whoami", "list_leads"] };
    const effective = pinEffectiveTools({ connectorId: a.id, allowedTools: ["whoami", "stack_health"], enabled: true }, narrowed);
    assert.deepEqual(effective, ["whoami"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
