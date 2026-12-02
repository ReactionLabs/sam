import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperativeRegistry, findOperativeForHeartbeat, operativeHeartbeatBlocker } from "./operatives.js";

// The operative gate for the operative heartbeat door
// (refusal-class sweep, 2026-12-01): `sam operative
// heartbeat <id>` rode OperativeRegistry.heartbeat with
// a raw id, and that seam answers an unknown id with
// false by contract (the UPDATE matches no row), so a
// phantom id, every folded form of a real operative id,
// and a real operative that is not in the available
// state all printed {renewed: false} and exited 0,
// byte-identical (scratch proof 2026-12-01: all three
// read renewed:false exit 0, the exact id once available
// read renewed:true), at the door the owner uses to
// renew one operative's liveness by hand. The CLI door
// now resolves the id FIRST through
// operativeHeartbeatBlocker / findOperativeForHeartbeat
// in operatives.ts (the operative registry's ONE source
// for this door) and rides only the resolved canonical
// id into heartbeat. heartbeat keeps its boolean
// contract for internal callers (coding-operatives and
// team-runtime ride it for an operative named by
// construction). Writer-set grading: every operative in
// the registry was created by OperativeRegistry.register
// with a randomUUID id, operatives are never deleted,
// and stored ids are read back as stored, so gating
// phantom ids out phantoms out no stored record; the
// unfiltered list still shows every record.

function fresh(): { path: string; offlineId: string; liveId: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sam-operative-heartbeat-gate-"));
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

test("operative heartbeat gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.equal(operativeHeartbeatBlocker(reg, f.offlineId), null);
    assert.equal(operativeHeartbeatBlocker(reg, f.liveId), null);
    assert.equal(findOperativeForHeartbeat(reg, f.offlineId).id, f.offlineId);
    assert.equal(findOperativeForHeartbeat(reg, f.liveId).state, "available");
  } finally { reg.close(); f.cleanup(); }
});

test("operative heartbeat gate: an unknown id names the registry and never a capability", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const refusal = operativeHeartbeatBlocker(reg, "nosuchoperative");
    assert.equal(refusal, "Unknown operative \"nosuchoperative\". Operatives: " + fullRegistry(f.path));
    assert.ok(!refusal!.includes("deep-research-x"));
    assert.ok(!refusal!.includes("coding"));
    assert.throws(() => findOperativeForHeartbeat(reg, "nosuchoperative"), /Unknown operative "nosuchoperative"/);
  } finally { reg.close(); f.cleanup(); }
});

test("operative heartbeat gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const folded = f.liveId.replace(/-/g, "").toUpperCase();
    assert.equal(
      operativeHeartbeatBlocker(reg, folded),
      "Unknown operative \"" + folded + "\". Operatives: " + fullRegistry(f.path) + ". Did you mean \"" + f.liveId + "\"?",
    );
    assert.throws(() => findOperativeForHeartbeat(reg, folded), new RegExp("Did you mean \"" + f.liveId + "\""));
  } finally { reg.close(); f.cleanup(); }
});

test("operative heartbeat gate: an empty registry reads none", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-operative-heartbeat-gate-"));
  const reg = new OperativeRegistry(join(dir, "missions.db"));
  try {
    assert.equal(operativeHeartbeatBlocker(reg, "nosuchoperative"), "Unknown operative \"nosuchoperative\". Operatives: none");
  } finally { reg.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("operative heartbeat gate: the resolved id renews an available operative and the raw seam keeps its contract", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    // Past the gate, an exact id for a real operative that is not
    // available still reads false - now a true statement about a
    // real operative - and an available one renews.
    assert.equal(reg.heartbeat(findOperativeForHeartbeat(reg, f.offlineId).id), false);
    assert.equal(reg.heartbeat(findOperativeForHeartbeat(reg, f.liveId).id), true);
    // The raw seam keeps its boolean contract for internal callers,
    // and no stored record is phantomed out by the gate.
    assert.equal(reg.heartbeat("nosuchoperative"), false);
    assert.equal(reg.list().length, 2);
  } finally { reg.close(); f.cleanup(); }
});
