import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoopJournal, findLoopForInspect, loopInspectBlocker } from "./agent-loop-journal.js";

// The loop gate for the loop inspect door
// (refusal-class sweep, 2026-12-01): `sam loop inspect
// <id>` rode AgentLoopJournal.get / events with a raw id,
// so an unknown id and every folded form of a real loop id
// printed {loop: null, events: []} and exited 0,
// byte-identical to "no such loop, nothing happened", at
// the door the owner uses to read back one loop's evidence
// after a crash (scratch proof 2026-12-01: a phantom id and
// the upper-case hyphenless fold of a planted loop both
// printed null/[] exit 0, while the exact id read the loop
// back). The CLI door now resolves the id FIRST through
// loopInspectBlocker / findLoopForInspect in
// agent-loop-journal.ts (the loop registry's ONE source
// for this door) and rides only the resolved canonical id
// into events. AgentLoopJournal.get keeps its undefined
// contract for internal callers (the journal's own event
// seam rides it and throws its own "Loop not found").
// Writer-set grading: every loop in the journal was
// created by journal.create inside a turn, its id named by
// construction, and loops are never deleted, so gating
// phantom ids out phantoms out no stored record; the
// unfiltered list still shows every record.

function fresh(): { path: string; runningId: string; doneId: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sam-loop-inspect-gate-"));
  const path = join(dir, "missions.db");
  const journal = new AgentLoopJournal(path);
  let runningId = "";
  let doneId = "";
  try {
    const running = journal.create("secret running goal");
    runningId = running.id;
    const done = journal.create("secret finished goal");
    doneId = done.id;
    journal.finish(done.id, "completed", "secret result text");
  } finally { journal.close(); }
  return { path, runningId, doneId, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

function fullRegistry(path: string): string {
  const journal = new AgentLoopJournal(path);
  try {
    return journal.all().map(r => r.id + " (state \"" + r.state + "\")").join(", ");
  } finally { journal.close(); }
}

test("loop inspect gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  const journal = new AgentLoopJournal(f.path);
  try {
    assert.equal(loopInspectBlocker(journal, f.runningId), null);
    assert.equal(loopInspectBlocker(journal, f.doneId), null);
    assert.equal(findLoopForInspect(journal, f.runningId).id, f.runningId);
    assert.equal(findLoopForInspect(journal, f.doneId).state, "completed");
    assert.ok(journal.events(findLoopForInspect(journal, f.runningId).id).length >= 1);
  } finally { journal.close(); f.cleanup(); }
});

test("loop inspect gate: an unknown id names the registry and never a goal or a result", () => {
  const f = fresh();
  const journal = new AgentLoopJournal(f.path);
  try {
    const refusal = loopInspectBlocker(journal, "nosuchloop");
    assert.equal(refusal, "Unknown loop \"nosuchloop\". Loops: " + fullRegistry(f.path));
    assert.ok(!refusal!.includes("secret running goal"));
    assert.ok(!refusal!.includes("secret finished goal"));
    assert.ok(!refusal!.includes("secret result text"));
    assert.throws(() => findLoopForInspect(journal, "nosuchloop"), /Unknown loop "nosuchloop"/);
  } finally { journal.close(); f.cleanup(); }
});

test("loop inspect gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  const journal = new AgentLoopJournal(f.path);
  try {
    const folded = f.runningId.replace(/-/g, "").toUpperCase();
    assert.equal(
      loopInspectBlocker(journal, folded),
      "Unknown loop \"" + folded + "\". Loops: " + fullRegistry(f.path) + ". Did you mean \"" + f.runningId + "\"?",
    );
    assert.throws(() => findLoopForInspect(journal, folded), new RegExp("Did you mean \"" + f.runningId + "\""));
  } finally { journal.close(); f.cleanup(); }
});

test("loop inspect gate: an empty registry reads none", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-loop-inspect-gate-"));
  const journal = new AgentLoopJournal(join(dir, "missions.db"));
  try {
    assert.equal(loopInspectBlocker(journal, "nosuchloop"), "Unknown loop \"nosuchloop\". Loops: none");
  } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("loop inspect gate: journal.get keeps its undefined contract for internal callers", () => {
  const f = fresh();
  const journal = new AgentLoopJournal(f.path);
  try {
    assert.equal(journal.get("nosuchloop"), undefined);
    assert.throws(() => journal.event("nosuchloop", "started", "probe"), /^Error: Loop not found$/);
    assert.equal(journal.all().length, 2);
  } finally { journal.close(); f.cleanup(); }
});
