import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { contextSummary, contextSummaryBlocker, findContextSummary, recordContextMeter } from "./context-meter.js";

// The read gate for the usage context door: the sibling
// filter doors on this census (usage summary --actor,
// preferences list, loops list) resolve a GIVEN name
// through their registry's ONE source before reading, but
// `sam usage context --actor <name>` rode contextSummary
// with a raw name, so an unknown or folded profile read
// as a ZERO summary with exit 0 (0 turns, 0 chars,
// lastAt null) - byte-identical in shape to a registered
// profile that genuinely recorded no turns. A folded
// typo ("DIP" for "dip") therefore read as that profile
// having carried no context, ever, at the door the owner
// uses to read what context a profile's turns injected.
// The door now resolves a GIVEN --actor FIRST through
// contextSummaryBlocker / findContextSummary; no --actor
// still summarizes every profile. contextSummary keeps
// its permissive contract for internal callers (they
// name their actor by construction, or not at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-usage-context-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function turn(root: string, actor: string, totalChars: number): void {
  recordContextMeter(root, { actor, route: "chat", systemChars: totalChars, lawChars: 0, recallChars: 0, standingChars: 0, summaryChars: 0, historyChars: 0, totalChars, totalWords: 1 });
}

test("usage context gate: sam and a registered profile read no blocker, and no actor summarizes every profile's turns", () => {
  const root = fresh();
  try {
    turn(root, "sam", 100);
    register(root, "second-shift");
    turn(root, "second-shift", 200);
    assert.equal(contextSummaryBlocker(root, "sam"), null);
    assert.equal(contextSummaryBlocker(root, "second-shift"), null);
    assert.equal(findContextSummary(root, { actor: "sam" }).totalChars, 100);
    assert.equal(findContextSummary(root).turns, 2);
    assert.equal(findContextSummary(root).totalChars, 300);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage context gate: an unknown actor refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = contextSummaryBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in usage context filter. Valid profiles: sam, second-shift");
    assert.throws(() => findContextSummary(root, { actor: "nosuchprofile" }), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage context gate: a folded actor is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const foldedWords = contextSummaryBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in usage context filter. Valid profiles: sam, dip, second-shift. Did you mean \"second-shift\"?");
    const foldedCase = contextSummaryBlocker(root, "DIP");
    assert.equal(foldedCase, "Unknown profile \"DIP\" in usage context filter. Valid profiles: sam, dip, second-shift. Did you mean \"dip\"?");
    assert.throws(() => findContextSummary(root, { actor: "DIP" }), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage context gate: a profile's turns read back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    turn(root, "sam", 100);
    turn(root, "second-shift", 200);
    turn(root, "second-shift", 50);
    const scoped = findContextSummary(root, { actor: "second-shift" });
    assert.equal(scoped.turns, 2);
    assert.equal(scoped.totalChars, 250);
    assert.equal(findContextSummary(root, { actor: "sam" }).totalChars, 100);
    // A registered profile with no recorded turns reads a true zero.
    register(root, "trading");
    const zero = findContextSummary(root, { actor: "trading" });
    assert.equal(zero.turns, 0);
    assert.equal(zero.totalChars, 0);
    assert.equal(zero.lastAt, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage context gate: a refused summary creates no context ledger and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findContextSummary(root, { actor: "Second Shift" }));
    assert.equal(existsSync(join(root, ".sam", "context.jsonl")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("usage context gate: contextSummary keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    turn(root, "trading", 70);
    assert.equal(contextSummary(root, { actor: "trading" }).totalChars, 70);
    const phantom = contextSummary(root, { actor: "nosuchprofile" });
    assert.equal(phantom.turns, 0);
    assert.equal(phantom.totalChars, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
