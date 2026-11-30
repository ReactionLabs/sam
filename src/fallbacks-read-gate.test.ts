import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { addProvider } from "./providers.js";
import { addFallbackRoute, failoverProfileBlocker, failoverReadBlocker, fallbackRoutes, findFallbacksForRead } from "./failover.js";

// The read gate for the agents fallbacks door: the
// add and clear doors on this registry both read it
// through failoverProfileBlocker, the ONE source, but
// `sam agents fallbacks <name>` rode fallbackRoutes
// with a raw name, so an unknown or folded profile
// read as a silent empty list with exit 0 - byte-
// identical to a real profile that genuinely has no
// failover routes. A folded typo ("Second Shift" for
// "second-shift") therefore read as no failover
// protection while the real profile's routes stood.
// The door now resolves FIRST through
// failoverReadBlocker / findFallbacksForRead, this
// door's names over failoverProfileBlocker.
// fallbackRoutes keeps its permissive contract for
// internal callers (turnRoutes names its profile by
// construction from the speaking chat).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-fallbacks-read-gate-")); }

const ENV: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", SAM_MODEL_PROVIDER: "minimax", SAM_MODEL: "MiniMax-M2.5", MINIMAX_API_KEY: "k", OPENAI_API_KEY: "o" };

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function seedProviders(root: string): void {
  addProvider(root, { id: "openai", endpoint: "https://api.openai.com/v1/chat/completions", keyEnv: "OPENAI_API_KEY", model: "gpt-4.1" }, ENV);
}

test("fallbacks read gate: sam and a registered profile read no blocker, and an empty list means no routes", () => {
  const root = fresh();
  try {
    assert.equal(failoverReadBlocker(root, "sam"), null);
    assert.deepEqual(findFallbacksForRead(root, "sam"), { profile: "sam", fallbacks: [] });
    register(root, "second-shift");
    assert.equal(failoverReadBlocker(root, "second-shift"), null);
    assert.deepEqual(findFallbacksForRead(root, "second-shift"), { profile: "second-shift", fallbacks: [] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fallbacks read gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = failoverReadBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in failover route detail. Valid profiles: sam, second-shift");
    assert.equal(blocker, failoverProfileBlocker(root, "nosuchprofile"));
    assert.throws(() => findFallbacksForRead(root, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fallbacks read gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = failoverReadBlocker(root, "Second Shift");
    assert.equal(blocker, "Unknown profile \"Second Shift\" in failover route detail. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.throws(() => findFallbacksForRead(root, "Second Shift"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fallbacks read gate: a registered profile's routes read back through the resolved door", () => {
  const root = fresh();
  try {
    seedProviders(root);
    register(root, "second-shift");
    addFallbackRoute(root, "second-shift", { provider: "openai", model: "gpt-4.1" }, ENV);
    assert.deepEqual(findFallbacksForRead(root, "second-shift"), { profile: "second-shift", fallbacks: [{ provider: "openai", model: "gpt-4.1" }] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fallbacks read gate: a refused read creates no store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findFallbacksForRead(root, "Second Shift"));
    assert.equal(existsSync(join(root, ".sam", "fallbacks.db")), false);
    assert.equal(existsSync(join(root, ".sam", "fallbacks.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fallbacks read gate: fallbackRoutes keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    seedProviders(root);
    addFallbackRoute(root, "trading", { provider: "openai", model: "gpt-4.1" }, ENV);
    assert.deepEqual(fallbackRoutes(root, "trading"), [{ provider: "openai", model: "gpt-4.1" }]);
    assert.deepEqual(fallbackRoutes(root, "nosuchprofile"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
