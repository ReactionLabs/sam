import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperativeRegistry, findOperativeForState, operativeStateIdBlocker } from "./operatives.js";

// The operative-id gate for the operative state door
// (refusal-class sweep, 2026-12-01): `sam operative
// state <id> <state>` validated its state argument
// through operativeStateBlocker but passed the id raw
// into OperativeRegistry.setState, and that seam
// answers an unknown id with false by contract (the
// UPDATE matches no row), so a phantom id and every
// folded form of a real operative id all printed
// {updated: false} and exited 0, byte-identical
// (scratch proof 2026-12-01: both read updated:false
// exit 0, the exact id read updated:true), at the door
// the owner uses to pause, resume, or offline one
// operative by hand. The CLI door now resolves the id
// FIRST (after the state gate) through
// operativeStateIdBlocker / findOperativeForState in
// operatives.ts (the operative registry's ONE source
// for this door) and rides only the resolved canonical
// id into setState. setState keeps its boolean contract
// for internal callers (a future internal caller names
// its operative by construction). Writer-set grading:
// every operative in the registry was created by
// OperativeRegistry.register with a randomUUID id,
// operatives are never deleted, and stored ids are read
// back as stored, so gating phantom ids out phantoms
// out no stored record; the unfiltered list still shows
// every record.

function fresh(): { path: string; offlineId: string; liveId: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sam-operative-state-id-gate-"));
  const path = join(dir, "missions.db");
  const reg = new OperativeRegistry(path);
  let offlineId = "";
  let liveId = "";
  try {
    const offline = reg.register({ name: "worker-offline", adapter: "codex", capabilities: ["deep-research-x"] });
    offlineId = offline.id;
    const live = reg.register({ name: "worker-live", adapter: "codex", capabilities: ["coding"] });
    liveId = live.id;
    reg.setState(live.id, "available");
  } finally { reg.close(); }
  return { path, offlineId, liveId, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

function fullRegistry(path: string): string {
  const reg = new OperativeRegistry(path);
  try {
    return reg.list().map(o => o.id + " (\"" + o.name + "\", state \"" + o.state + "\")").join(", ");
  } finally { reg.close(); }
}

test("operative state id gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.equal(operativeStateIdBlocker(reg, f.offlineId), null);
    assert.equal(operativeStateIdBlocker(reg, f.liveId), null);
    assert.equal(findOperativeForState(reg, f.offlineId).id, f.offlineId);
    assert.equal(findOperativeForState(reg, f.liveId).state, "available");
  } finally { reg.close(); f.cleanup(); }
});

test("operative state id gate: an unknown id names the registry and never a capability", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const refusal = operativeStateIdBlocker(reg, "nosuchoperative");
    assert.equal(refusal, "Unknown operative \"nosuchoperative\". Operatives: " + fullRegistry(f.path));
    assert.ok(!refusal!.includes("deep-research-x"));
    assert.ok(!refusal!.includes("coding"));
    assert.throws(() => findOperativeForState(reg, "nosuchoperative"), /Unknown operative "nosuchoperative"/);
  } finally { reg.close(); f.cleanup(); }
});

test("operative state id gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const folded = f.liveId.replace(/-/g, "").toUpperCase();
    assert.equal(
      operativeStateIdBlocker(reg, folded),
      "Unknown operative \"" + folded + "\". Operatives: " + fullRegistry(f.path) + ". Did you mean \"" + f.liveId + "\"?",
    );
    assert.throws(() => findOperativeForState(reg, folded), new RegExp("Did you mean \"" + f.liveId + "\""));
  } finally { reg.close(); f.cleanup(); }
});

test("operative state id gate: an empty registry reads none", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-operative-state-id-gate-"));
  const reg = new OperativeRegistry(join(dir, "missions.db"));
  try {
    assert.equal(operativeStateIdBlocker(reg, "nosuchoperative"), "Unknown operative \"nosuchoperative\". Operatives: none");
  } finally { reg.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("operative state id gate: the resolved id updates the operative and the raw seam keeps its contract", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    // Past the gate, the resolved canonical id updates for real.
    assert.equal(reg.setState(findOperativeForState(reg, f.offlineId).id, "paused"), true);
    assert.equal(reg.list().find(o => o.id === f.offlineId)!.state, "paused");
    // The raw seam keeps its boolean contract for internal callers,
    // and no stored record is phantomed out by the gate.
    assert.equal(reg.setState("nosuchoperative", "paused"), false);
    assert.equal(reg.list().length, 2);
  } finally { reg.close(); f.cleanup(); }
});
