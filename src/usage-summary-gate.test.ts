import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { findUsageSummary, recordUsage, usageSummary, usageSummaryBlocker } from "./usage.js";

// The read gate for the usage summary door: the
// sibling filter doors on this census (preferences
// list, loops list) resolve a GIVEN --profile through
// their registry's ONE source before reading, but
// `sam usage summary --actor <name>` rode
// usageSummary with a raw name, so an unknown or
// folded profile read as a ZERO summary with exit 0
// (0 calls, 0 tokens, lastAt null) - byte-identical
// in shape to a registered profile that genuinely
// spent nothing. A folded typo ("DIP" for "dip")
// therefore read as that profile having spent
// nothing, ever, at the door the owner uses to read
// what a profile has spent. The door now resolves a
// GIVEN --actor FIRST through usageSummaryBlocker /
// findUsageSummary; no --actor still summarizes
// every profile. usageSummary keeps its permissive
// contract for internal callers (the dashboard
// status and the observability fold name their
// actor by construction, or not at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-usage-summary-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function spend(root: string, actor: string, totalTokens: number): void {
  recordUsage(root, { actor, route: "chat", tier: "main", model: "mock", promptTokens: totalTokens - 1, completionTokens: 1, totalTokens });
}

test("usage summary gate: sam and a registered profile read no blocker, and no actor summarizes every profile's spend", () => {
  const root = fresh();
  try {
    spend(root, "sam", 10);
    register(root, "second-shift");
    spend(root, "second-shift", 20);
    assert.equal(usageSummaryBlocker(root, "sam"), null);
    assert.equal(usageSummaryBlocker(root, "second-shift"), null);
    assert.equal(findUsageSummary(root, { actor: "sam" }).totalTokens, 10);
    assert.equal(findUsageSummary(root).calls, 2);
    assert.equal(findUsageSummary(root).totalTokens, 30);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage summary gate: an unknown actor refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = usageSummaryBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in usage summary filter. Valid profiles: sam, second-shift");
    assert.throws(() => findUsageSummary(root, { actor: "nosuchprofile" }), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage summary gate: a folded actor is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const foldedWords = usageSummaryBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in usage summary filter. Valid profiles: sam, dip, second-shift. Did you mean \"second-shift\"?");
    const foldedCase = usageSummaryBlocker(root, "DIP");
    assert.equal(foldedCase, "Unknown profile \"DIP\" in usage summary filter. Valid profiles: sam, dip, second-shift. Did you mean \"dip\"?");
    assert.throws(() => findUsageSummary(root, { actor: "DIP" }), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage summary gate: a profile's spend reads back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    spend(root, "sam", 10);
    spend(root, "second-shift", 20);
    spend(root, "second-shift", 5);
    const scoped = findUsageSummary(root, { actor: "second-shift" });
    assert.equal(scoped.calls, 2);
    assert.equal(scoped.totalTokens, 25);
    assert.deepEqual(Object.keys(scoped.byActor), ["second-shift"]);
    assert.equal(findUsageSummary(root, { actor: "sam" }).totalTokens, 10);
    // A registered profile with no recorded spend reads a true zero.
    register(root, "trading");
    const zero = findUsageSummary(root, { actor: "trading" });
    assert.equal(zero.calls, 0);
    assert.equal(zero.totalTokens, 0);
    assert.equal(zero.lastAt, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage summary gate: a refused summary creates no usage ledger and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findUsageSummary(root, { actor: "Second Shift" }));
    assert.equal(existsSync(join(root, ".sam", "usage.jsonl")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage summary gate: usageSummary keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    spend(root, "trading", 7);
    assert.equal(usageSummary(root, { actor: "trading" }).totalTokens, 7);
    const phantom = usageSummary(root, { actor: "nosuchprofile" });
    assert.equal(phantom.calls, 0);
    assert.equal(phantom.totalTokens, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
