import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperativeRegistry, findOperativeForAssignmentActive, operativeAssignmentActiveBlocker } from "./operatives.js";
import { AssignmentLeases } from "./assignment-leases.js";

// The operative gate for the assignment active door
// (refusal-class sweep, 2026-12-01): `sam assignment
// active <operative-id>` rode AssignmentLeases.active
// with a raw id, and that seam answers an unknown id
// with [] by contract (the SELECT matches no row), so a
// phantom id and every folded form of a real operative
// id printed [] and exited 0, byte-identical to a real
// operative that simply holds no active leases (scratch
// proof 2026-12-01: phantom and folded both read []
// exit 0 while the exact id read its lease back), at
// the door the owner uses to read back one operative's
// live leases. The CLI door now resolves the id FIRST
// through operativeAssignmentActiveBlocker /
// findOperativeForAssignmentActive in operatives.ts
// (the operative registry's ONE source for this door,
// riding the same operativeIdBlocker core as the
// heartbeat and state doors) and rides only the
// resolved canonical id into active; the gate runs
// before the leases store is opened, so a refused read
// creates no lease store. active keeps its [] contract
// for internal callers (it has none today; a future
// internal caller names its operative by construction).
// Writer-set grading: every operative in the registry
// was created by OperativeRegistry.register with a
// randomUUID id, operatives are never deleted, and
// leases are written only by claim for an operative
// named by construction (the FK ties every stored lease
// to a registered operative), so gating phantom ids out
// phantoms out no stored record; the unfiltered
// registry still shows every record.

function fresh(): { path: string; idleId: string; busyId: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sam-assignment-active-gate-"));
  const path = join(dir, "missions.db");
  const reg = new OperativeRegistry(path);
  let idleId = "";
  let busyId = "";
  try {
    const idle = reg.register({ name: "worker-idle", adapter: "codex", capabilities: ["deep-research-x"] });
    idleId = idle.id;
    const busy = reg.register({ name: "worker-busy", adapter: "codex", capabilities: ["coding"] });
    busyId = busy.id;
    reg.setState(busy.id, "available");
  } finally { reg.close(); }
  return { path, idleId, busyId, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

function fullRegistry(path: string): string {
  const reg = new OperativeRegistry(path);
  try {
    return reg.list().map(o => o.id + " (\"" + o.name + "\", state \"" + o.state + "\")").join(", ");
  } finally { reg.close(); }
}

test("assignment active gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.equal(operativeAssignmentActiveBlocker(reg, f.idleId), null);
    assert.equal(operativeAssignmentActiveBlocker(reg, f.busyId), null);
    assert.equal(findOperativeForAssignmentActive(reg, f.idleId).id, f.idleId);
    assert.equal(findOperativeForAssignmentActive(reg, f.busyId).state, "available");
  } finally { reg.close(); f.cleanup(); }
});

test("assignment active gate: an unknown id names the registry and never a capability", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const refusal = operativeAssignmentActiveBlocker(reg, "nosuchoperative");
    assert.equal(refusal, "Unknown operative \"nosuchoperative\". Operatives: " + fullRegistry(f.path));
    assert.ok(!refusal!.includes("deep-research-x"));
    assert.ok(!refusal!.includes("coding"));
    assert.throws(() => findOperativeForAssignmentActive(reg, "nosuchoperative"), /Unknown operative "nosuchoperative"/);
  } finally { reg.close(); f.cleanup(); }
});

test("assignment active gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const folded = f.busyId.replace(/-/g, "").toUpperCase();
    assert.equal(
      operativeAssignmentActiveBlocker(reg, folded),
      "Unknown operative \"" + folded + "\". Operatives: " + fullRegistry(f.path) + ". Did you mean \"" + f.busyId + "\"?",
    );
    assert.throws(() => findOperativeForAssignmentActive(reg, folded), new RegExp("Did you mean \"" + f.busyId + "\""));
  } finally { reg.close(); f.cleanup(); }
});

test("assignment active gate: an empty registry reads none", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-assignment-active-gate-"));
  const reg = new OperativeRegistry(join(dir, "missions.db"));
  try {
    assert.equal(operativeAssignmentActiveBlocker(reg, "nosuchoperative"), "Unknown operative \"nosuchoperative\". Operatives: none");
  } finally { reg.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("assignment active gate: the resolved id reads its leases back and the raw seam keeps its contract", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  const leases = new AssignmentLeases(f.path);
  try {
    const now = Date.now();
    const lease = leases.claim(f.busyId, "task-alpha", now, 60_000);
    assert.ok(lease);
    // Past the gate, the resolved canonical id reads the lease back,
    // and an exact id with no active leases still reads [] - now a
    // true statement about a real operative.
    const resolvedBusy = findOperativeForAssignmentActive(reg, f.busyId).id;
    assert.deepEqual(leases.active(resolvedBusy, now).map(l => l.id), [lease.id]);
    assert.deepEqual(leases.active(findOperativeForAssignmentActive(reg, f.idleId).id, now), []);
    // The raw seam keeps its [] contract for internal callers, and
    // no stored record is phantomed out by the gate.
    assert.deepEqual(leases.active("nosuchoperative", now), []);
    assert.equal(reg.list().length, 2);
  } finally { leases.close(); reg.close(); f.cleanup(); }
});
