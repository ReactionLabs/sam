import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { connectors, readOnlyTools, type Connector } from "./connectors.js";
import { ChatStore } from "./chats.js";

// Multi-connector profile pins (#109, the manager completion).
//
// A profile used to pin exactly ONE connector: agent_profiles
// .connector_id, a single column every routing door read. The
// connector registry itself was never single (it holds up to
// 32 named connectors); only the pin was. This module is the
// pin SET: a profile may pin several connectors, each pin
// carrying its own allowedTools ceiling (a narrowing of the
// connector's own allowedTools, itself inside the read-only
// universe) and its own enabled flag, so one pin can be parked
// without unpinning it.
//
// Storage: a new table in the connector store
// (.sam/connectors.db, beside pair_allowlist), one row per
// profile holding the pin set as JSON. MIGRATION IS READ-TIME
// ONLY: a profile with no pin-set row but a legacy
// agent_profiles.connector_id reads as a one-element pin set
// synthesized from the legacy column (ceiling = the
// connector's own allowedTools, enabled = true). Nothing is
// rewritten; the legacy column stays the record until an
// operator writes a pin set, at which point the pin-set row
// governs and the legacy column is simply no longer read for
// that profile. A pin set written EMPTY is a real stored
// state (the operator unpinned everything) and does NOT fall
// back to the legacy column.
//
// Grades: every stored pin set is graded at the read seams
// through assertProfilePinSet, in the codebase's assert*
// discipline - shape only, named errors, never a value. The
// writers grade by construction.
export interface ProfileConnectorPin {
  connectorId: string;
  allowedTools: string[];
  enabled: boolean;
  /** True when this pin was synthesized from the legacy
   *  single-pin column at read time (no pin-set row exists). */
  legacy?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PROFILE_PIN_LIMIT = 32;

function pinsDbFile(root: string): string {
  return join(resolve(root), ".sam", "connectors.db");
}

function shapeError(message: string): Error & { profilePinShape?: boolean } {
  const error = new Error(message) as Error & { profilePinShape?: boolean };
  error.profilePinShape = true;
  return error;
}

export function isProfilePinShapeError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { profilePinShape?: boolean }).profilePinShape === true;
}

/** Grade one stored pin set. Shape only: an array of at most
 *  PROFILE_PIN_LIMIT plain records, each with a UUID-shaped
 *  connectorId, an allowedTools list whose every entry is a
 *  non-empty string naming a tool in the read-only universe
 *  (a pin ceiling may only narrow that universe), and a real
 *  boolean enabled. Duplicate connectorIds in one set are
 *  refused: two ceilings for one connector is an ambiguity
 *  the router must never have to resolve by guessing. */
export function assertProfilePinSet(value: unknown): asserts value is ProfileConnectorPin[] {
  if (!Array.isArray(value) || value.length > PROFILE_PIN_LIMIT) {
    throw shapeError("Profile connector pins is not a valid pin set");
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw shapeError("Profile connector pins is not a valid pin set");
    }
    const pin = entry as { connectorId?: unknown; allowedTools?: unknown; enabled?: unknown };
    if (typeof pin.connectorId !== "string" || !UUID_RE.test(pin.connectorId)) {
      throw shapeError("Profile connector pin connector id is not a valid connector id");
    }
    if (seen.has(pin.connectorId)) {
      throw shapeError("Profile connector pins is not a valid pin set");
    }
    seen.add(pin.connectorId);
    if (!Array.isArray(pin.allowedTools) || pin.allowedTools.some((t) => typeof t !== "string" || !t || !readOnlyTools.has(t))) {
      throw shapeError("Profile connector pin allowed tools is not a valid tool list");
    }
    if (typeof pin.enabled !== "boolean") {
      throw shapeError("Profile connector pin enabled is not a boolean");
    }
  }
}

function openPinsStore(root: string, create: boolean): Database.Database | null {
  const file = pinsDbFile(root);
  if (!existsSync(file)) {
    if (!create) return null;
    mkdirSync(join(resolve(root), ".sam"), { recursive: true, mode: 0o700 });
  }
  const db = openDatabase(file);
  if (create) {
    db.exec("CREATE TABLE IF NOT EXISTS profile_connector_pins (profile TEXT PRIMARY KEY, data TEXT NOT NULL)");
  } else {
    // A pure read creates nothing: without the table there
    // is no pin-set row, and the table is not made.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='profile_connector_pins'").all();
    if (!tables.length) { db.close(); return null; }
  }
  return db;
}

function readPinSetRow(root: string, profile: string): ProfileConnectorPin[] | null {
  const db = openPinsStore(root, false);
  if (!db) return null;
  try {
    const row = db.prepare("SELECT data FROM profile_connector_pins WHERE profile = ?").get(profile) as { data: string } | undefined;
    if (!row) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(row.data); } catch { throw shapeError("Profile connector pins is not a valid pin set"); }
    assertProfilePinSet(parsed);
    return parsed;
  } finally { db.close(); }
}

function legacyPin(root: string, profile: string): ProfileConnectorPin[] {
  let connectorId: string | null = null;
  try {
    const store = new ChatStore(root);
    try {
      const agent = store.agents().find((a) => a.name === profile);
      connectorId = agent?.connector_id ?? null;
    } finally { store.close(); }
  } catch { connectorId = null; }
  if (!connectorId) return [];
  const connector = connectors(root).find((c) => c.id === connectorId);
  return [{
    connectorId,
    allowedTools: connector ? [...connector.allowedTools] : [],
    enabled: true,
    legacy: true,
  }];
}

/** The profile's pin set: the stored pin-set row when one
 *  exists (graded), else the legacy single pin read as a
 *  one-element set, else no pins. */
export function profileConnectorPins(root: string, profile: string): ProfileConnectorPin[] {
  const stored = readPinSetRow(root, profile);
  if (stored !== null) return stored;
  return legacyPin(root, profile);
}

/** The tools a pin actually authorizes: the pin's ceiling
 *  intersected with the connector's own allowedTools and the
 *  read-only universe. All three ceilings bind; the narrowest
 *  wins. */
export function pinEffectiveTools(pin: ProfileConnectorPin, connector: Connector): string[] {
  return pin.allowedTools.filter((t) => readOnlyTools.has(t) && connector.allowedTools.includes(t));
}

/** Write a profile's pin set. Every pin must name a
 *  registered connector (by id), its ceiling must narrow
 *  that connector's own allowedTools, and the whole set is
 *  graded before it is stored. Writing replaces the legacy
 *  single-pin read for this profile from this point on. */
export function setProfileConnectorPins(root: string, profile: string, pins: ProfileConnectorPin[]): ProfileConnectorPin[] {
  assertProfilePinSet(pins.map((p) => ({ connectorId: p.connectorId, allowedTools: p.allowedTools, enabled: p.enabled })));
  const known = connectors(root);
  for (const pin of pins) {
    const connector = known.find((c) => c.id === pin.connectorId);
    if (!connector) {
      throw new Error("Unknown connector \"" + pin.connectorId + "\" in profile pin. Valid connectors: " + (known.length ? known.map((c) => c.name + " (" + c.id + ")").join(", ") : "none registered"));
    }
    const beyond = pin.allowedTools.filter((t) => !connector.allowedTools.includes(t));
    if (beyond.length) {
      throw new Error("Profile pin for connector \"" + connector.name + "\" widens past the connector's own approved tools: " + beyond.join(", "));
    }
  }
  const clean: ProfileConnectorPin[] = pins.map((p) => ({ connectorId: p.connectorId, allowedTools: [...p.allowedTools], enabled: p.enabled }));
  const db = openPinsStore(root, true)!;
  try {
    db.prepare("INSERT INTO profile_connector_pins (profile, data) VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET data = excluded.data")
      .run(profile, JSON.stringify(clean));
  } finally { db.close(); }
  return clean;
}

/** Clear a profile's pin set (a stored empty set: the legacy
 *  column no longer governs this profile either). */
export function clearProfileConnectorPins(root: string, profile: string): void {
  setProfileConnectorPins(root, profile, []);
}
