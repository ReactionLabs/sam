import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRouteForUsageSummary, findUsageSummary, readUsage, recordUsage, usageRouteBlocker, usageSummary } from "./usage.js";

// The route gate for the usage summary door: the sibling
// --actor filter on this door resolves a GIVEN name through
// the profile registry's ONE source before reading
// (usageSummaryBlocker, 2026-11-30), but `sam usage summary
// --route <route>` rode usageSummary with the raw route, so
// an unknown or folded route read as the ZERO summary with
// exit 0 (0 calls, 0 tokens, lastAt null) - byte-identical
// in shape to a real route that genuinely spent nothing. A
// folded typo ("Heart-Beat" for "heartbeat") therefore read
// as that route having spent nothing, ever, at the door the
// owner uses to read what a route has spent (live proof
// 2026-12-02: exact "heartbeat" read 138 calls / 1,442,752
// tokens on the live install while "Heart-Beat" printed the
// zero summary exit 0). The route was left raw under the
// note that --route / --model name provider facts, not
// registry entries - true for --model (a provider's model
// id, free-form), but the route is SAM's own closed
// TurnRoute vocabulary (TURN_ROUTES in budgets.ts). The
// door now resolves a GIVEN --route FIRST through
// usageRouteBlocker / findRouteForUsageSummary; no --route
// still summarizes every route. usageSummary keeps its
// permissive contract for internal callers (the dashboard
// status and the observability fold name their route by
// construction, or not at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-usage-route-gate-")); }

function spend(root: string, route: "chat" | "heartbeat" | "background", totalTokens: number): void {
  recordUsage(root, { actor: "sam", route, tier: "main", model: "mock", promptTokens: totalTokens - 1, completionTokens: 1, totalTokens });
}

test("usage route gate: the three exact routes read no blocker, and no route summarizes every route's spend", () => {
  const root = fresh();
  try {
    spend(root, "chat", 10);
    spend(root, "heartbeat", 20);
    spend(root, "background", 30);
    assert.equal(usageRouteBlocker("chat"), null);
    assert.equal(usageRouteBlocker("heartbeat"), null);
    assert.equal(usageRouteBlocker("background"), null);
    assert.equal(findRouteForUsageSummary("heartbeat"), "heartbeat");
    assert.equal(findUsageSummary(root, { route: "chat" }).totalTokens, 10);
    assert.equal(findUsageSummary(root, { route: "heartbeat" }).totalTokens, 20);
    assert.equal(findUsageSummary(root, { route: "background" }).totalTokens, 30);
    assert.equal(findUsageSummary(root).calls, 3);
    assert.equal(findUsageSummary(root).totalTokens, 60);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage route gate: an unknown route refuses naming the vocabulary", () => {
  const blocker = usageRouteBlocker("nosuchroute");
  assert.equal(blocker, "Unknown route \"nosuchroute\" in usage summary filter. Valid routes: chat, heartbeat, background");
  assert.throws(() => findRouteForUsageSummary("nosuchroute"), new Error(blocker as string));
  const root = fresh();
  try {
    spend(root, "chat", 10);
    assert.throws(() => findUsageSummary(root, { route: "nosuchroute" }), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage route gate: a folded route is refused with the one fold correction", () => {
  const root = fresh();
  try {
    spend(root, "heartbeat", 20);
    const foldedCase = usageRouteBlocker("Heartbeat");
    assert.equal(foldedCase, "Unknown route \"Heartbeat\" in usage summary filter. Valid routes: chat, heartbeat, background. Did you mean \"heartbeat\"?");
    const foldedHyphen = usageRouteBlocker("heart-beat");
    assert.equal(foldedHyphen, "Unknown route \"heart-beat\" in usage summary filter. Valid routes: chat, heartbeat, background. Did you mean \"heartbeat\"?");
    const foldedSpace = usageRouteBlocker("Heart Beat");
    assert.equal(foldedSpace, "Unknown route \"Heart Beat\" in usage summary filter. Valid routes: chat, heartbeat, background. Did you mean \"heartbeat\"?");
    const foldedUpper = usageRouteBlocker("BACKGROUND");
    assert.equal(foldedUpper, "Unknown route \"BACKGROUND\" in usage summary filter. Valid routes: chat, heartbeat, background. Did you mean \"background\"?");
    assert.throws(() => findUsageSummary(root, { route: "heart-beat" }), new Error(foldedHyphen as string));
    // The refusal spent nothing and read nothing back: the
    // exact route still reads its spend in full afterwards.
    assert.equal(findUsageSummary(root, { route: "heartbeat" }).totalTokens, 20);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage route gate: an empty route refuses naming the vocabulary, with no correction", () => {
  assert.equal(usageRouteBlocker(""), "Unknown route \"\" in usage summary filter. Valid routes: chat, heartbeat, background");
});

test("usage route gate: every stored row's route passes the gate (the writer set is the TurnRoute vocabulary alone)", () => {
  const root = fresh();
  try {
    spend(root, "chat", 10);
    spend(root, "heartbeat", 20);
    spend(root, "background", 30);
    const rows = readUsage(root);
    assert.equal(rows.length, 3);
    for (const row of rows) assert.equal(usageRouteBlocker(row.route), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage route gate: usageSummary itself keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    spend(root, "chat", 10);
    const zero = usageSummary(root, { route: "nosuchroute" });
    assert.equal(zero.calls, 0);
    assert.equal(zero.totalTokens, 0);
    assert.equal(zero.lastAt, null);
    assert.equal(usageSummary(root, { route: "chat" }).totalTokens, 10);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
