import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { actionProfileBlocker } from "./actions.js";

// Per-client grants for the SAM MCP server (#109).
//
// AUTH IS THE PRODUCT: the server answers nothing without a
// credential, and the credential is a GRANT - a stored,
// graded record naming one client, one scoped profile, and
// the exact server tools that client may call. The token
// itself is shown once at creation and stored only as its
// SHA-256 hash; a grant row read back can never leak it.
//
// NEW CONNECTIONS ARRIVE READ-ONLY: a grant created without
// an explicit tool list holds exactly the read-only server
// tools. Widening a grant to a mutating tool is a stored
// record change through this module's writers (the CLI),
// never a flag in code, and every stored record is graded
// at read in the assert* discipline: shape only, named
// errors, never a value (a token hash is authorization
// data and never enters an error).
export const MCP_SERVER_READ_TOOLS: readonly string[] = ["sam_status", "sam_memory_recall", "sam_scorecard"];
export const MCP_SERVER_MUTATING_TOOLS: readonly string[] = ["sam_chat_turn", "sam_memory_write", "sam_propose_action"];
export const MCP_SERVER_TOOLS: readonly string[] = [...MCP_SERVER_READ_TOOLS, ...MCP_SERVER_MUTATING_TOOLS];
/** Server tools that may NEVER be widened to: none of the
 *  server tools execute an action directly (mutating tools
 *  create gated proposals), and the pair/spawn action kinds
 *  are refused inside sam_propose_action itself. */
export const MCP_SERVER_GRANT_LIMIT = 64;

export interface McpServerGrant {
  id: string;
  name: string;
  profile: string;
  tokenHash: string;
  tools: string[];
  enabled: boolean;
  createdAt: string;
}

const NAME_RE = /^[A-Za-z0-9 _.-]{1,64}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

function grantsDbFile(root: string): string {
  return join(resolve(root), ".sam", "mcp-server.db");
}

function shapeError(message: string): Error & { mcpGrantShape?: boolean } {
  const error = new Error(message) as Error & { mcpGrantShape?: boolean };
  error.mcpGrantShape = true;
  return error;
}

export function isMcpGrantShapeError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { mcpGrantShape?: boolean }).mcpGrantShape === true;
}

export function assertMcpServerGrant(value: unknown): asserts value is McpServerGrant {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw shapeError("MCP server grant is not a valid grant record");
  }
  const g = value as { id?: unknown; name?: unknown; profile?: unknown; tokenHash?: unknown; tools?: unknown; enabled?: unknown; createdAt?: unknown };
  if (typeof g.id !== "string" || !g.id) throw shapeError("MCP server grant id is not a valid grant id");
  if (typeof g.name !== "string" || !NAME_RE.test(g.name)) throw shapeError("MCP server grant name is not a valid grant name");
  if (typeof g.profile !== "string" || !g.profile) throw shapeError("MCP server grant profile is not a valid profile name");
  if (typeof g.tokenHash !== "string" || !HASH_RE.test(g.tokenHash)) throw shapeError("MCP server grant token hash is not a valid token hash");
  if (!Array.isArray(g.tools) || g.tools.some((t) => typeof t !== "string" || !MCP_SERVER_TOOLS.includes(t))) {
    throw shapeError("MCP server grant tools is not a valid tool list");
  }
  if (typeof g.enabled !== "boolean") throw shapeError("MCP server grant enabled is not a boolean");
  if (typeof g.createdAt !== "string" || !g.createdAt) throw shapeError("MCP server grant created-at is not a valid timestamp");
}

function openGrantsStore(root: string, create: boolean): Database.Database | null {
  const file = grantsDbFile(root);
  if (!existsSync(file)) {
    if (!create) return null;
    mkdirSync(join(resolve(root), ".sam"), { recursive: true, mode: 0o700 });
  }
  const db = openDatabase(file);
  db.exec("CREATE TABLE IF NOT EXISTS mcp_grants (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  return db;
}

function rowToGrant(data: string): McpServerGrant | null {
  try {
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== "object") return null;
    assertMcpServerGrant(value);
    return value;
  } catch (error) {
    if (isMcpGrantShapeError(error)) throw error;
    return null;
  }
}

export function listMcpServerGrants(root: string): McpServerGrant[] {
  const db = openGrantsStore(root, false);
  if (!db) return [];
  try {
    const rows = db.prepare("SELECT data FROM mcp_grants ORDER BY rowid").all() as Array<{ data: string }>;
    const grants: McpServerGrant[] = [];
    for (const row of rows) { const g = rowToGrant(row.data); if (g) grants.push(g); }
    return grants;
  } finally { db.close(); }
}

export function hashMcpToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Create a grant. Default tools are exactly the read-only
 *  set; naming mutating tools is the operator's explicit
 *  widening act, stored on the record. The returned token
 *  is shown ONCE (here and the CLI that prints it); only
 *  its hash is stored. */
export function createMcpServerGrant(
  root: string,
  input: { name: string; profile: string; tools?: string[] },
): { grant: McpServerGrant; token: string } {
  if (!NAME_RE.test(input.name ?? "")) throw new Error("Invalid MCP server grant name");
  const profileBlocker = actionProfileBlocker(root, input.profile);
  if (profileBlocker) throw new Error(profileBlocker);
  const tools = input.tools ?? [...MCP_SERVER_READ_TOOLS];
  const unknown = tools.filter((t) => !MCP_SERVER_TOOLS.includes(t));
  if (unknown.length) {
    throw new Error("Unknown SAM MCP server tool(s): " + unknown.join(", ") + ". Valid tools: " + MCP_SERVER_TOOLS.join(", "));
  }
  const existing = listMcpServerGrants(root);
  if (existing.length >= MCP_SERVER_GRANT_LIMIT) throw new Error("MCP server grant limit reached");
  if (existing.some((g) => g.name === input.name)) throw new Error("An MCP server grant named \"" + input.name + "\" already exists");
  const token = randomBytes(32).toString("hex");
  const grant: McpServerGrant = {
    id: randomUUID(),
    name: input.name,
    profile: input.profile,
    tokenHash: hashMcpToken(token),
    tools: [...new Set(tools)],
    enabled: true,
    createdAt: new Date().toISOString(),
  };
  assertMcpServerGrant(grant);
  const db = openGrantsStore(root, true)!;
  try {
    db.prepare("INSERT INTO mcp_grants (id, data) VALUES (?, ?)").run(grant.id, JSON.stringify(grant));
  } finally { db.close(); }
  return { grant, token };
}

/** The per-request credential check. Compares hashes in
 *  constant time against every enabled grant; a disabled
 *  or unknown token resolves to no grant. */
export function findMcpServerGrantByToken(root: string, token: string | null | undefined): McpServerGrant | null {
  if (!token || typeof token !== "string") return null;
  const hash = Buffer.from(hashMcpToken(token), "hex");
  for (const grant of listMcpServerGrants(root)) {
    if (!grant.enabled) continue;
    const stored = Buffer.from(grant.tokenHash, "hex");
    if (stored.length === hash.length && timingSafeEqual(stored, hash)) return grant;
  }
  return null;
}

/** The ONE source for the grant-name refusal the CLI doors
 *  ride: an unknown name refuses naming the grant registry,
 *  with a fold correction when exactly one grant name
 *  matches folded for case and separators. Null means the
 *  name resolves. */
export function mcpServerGrantBlocker(root: string, name: string): string | null {
  const known = listMcpServerGrants(root);
  if (known.some((g) => g.name === name)) return null;
  const fold = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const target = fold(name ?? "");
  const matches = target ? known.filter((g) => fold(g.name) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown MCP server grant \"" + name + "\". Valid grants: " + (known.length ? known.map((g) => g.name).join(", ") : "none created") + (fix ? ". Did you mean \"" + fix.name + "\"?" : "");
}

export function setMcpServerGrantEnabled(root: string, name: string, enabled: boolean): McpServerGrant | null {
  const db = openGrantsStore(root, false);
  if (!db) return null;
  try {
    const rows = db.prepare("SELECT id, data FROM mcp_grants ORDER BY rowid").all() as Array<{ id: string; data: string }>;
    for (const row of rows) {
      const grant = rowToGrant(row.data);
      if (grant && grant.name === name) {
        const next = { ...grant, enabled };
        assertMcpServerGrant(next);
        db.prepare("UPDATE mcp_grants SET data = ? WHERE id = ?").run(JSON.stringify(next), row.id);
        return next;
      }
    }
    return null;
  } finally { db.close(); }
}

/** Widen or narrow a grant's tool list: a stored record
 *  change, graded before it is written. */
export function setMcpServerGrantTools(root: string, name: string, tools: string[]): McpServerGrant | null {
  const unknown = tools.filter((t) => !MCP_SERVER_TOOLS.includes(t));
  if (unknown.length) {
    throw new Error("Unknown SAM MCP server tool(s): " + unknown.join(", ") + ". Valid tools: " + MCP_SERVER_TOOLS.join(", "));
  }
  const db = openGrantsStore(root, false);
  if (!db) return null;
  try {
    const rows = db.prepare("SELECT id, data FROM mcp_grants ORDER BY rowid").all() as Array<{ id: string; data: string }>;
    for (const row of rows) {
      const grant = rowToGrant(row.data);
      if (grant && grant.name === name) {
        const next = { ...grant, tools: [...new Set(tools)] };
        assertMcpServerGrant(next);
        db.prepare("UPDATE mcp_grants SET data = ? WHERE id = ?").run(JSON.stringify(next), row.id);
        return next;
      }
    }
    return null;
  } finally { db.close(); }
}
