import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperativeRegistry, findOperativeForAssignmentFinish, operativeAssignmentFinishBlocker } from "./operatives.js";
import { AssignmentLeases, findLeaseForAssignmentFinish, leaseAssignmentFinishBlocker } from "./assignment-leases.js";

// The registry gates for the assignment finish door
// (refusal-class sweep, 2026-12-02): `sam assignment
// finish <lease-id> <operative-id> <generation>` rode
// AssignmentLeases.finish with both ids raw, and that
// seam answers an unknown id with false by contract
// (the UPDATE matches no row), so a phantom lease id,
// every folded form of a real lease id, a phantom
// operative id beside a real lease, and a real lease
// with a wrong generation all printed {finished:
// false} and exited 0, byte-identical (scratch proof
// 2026-12-02: all four identical, the exact triple
// printed {finished: true}; live proof the same run:
// the live lease registry is genuinely empty and a
// phantom finish still printed {finished: false} exit
// 0), at the door the owner uses to close out one
// operative's lease by hand. The CLI door now resolves
// the lease id FIRST through
// leaseAssignmentFinishBlocker /
// findLeaseForAssignmentFinish in assignment-leases.ts
// (the lease registry's ONE source for this door: an
// exact id in any state reads no blocker, anything
// else refuses with the value echoed and the leases
// named by id, operative, generation, and state only -
// a lease's task id never enters a refusal - plus a
// fold correction when exactly one lease id matches
// folded for case and separators) and the operative id
// through operativeAssignmentFinishBlocker /
// findOperativeForAssignmentFinish in operatives.ts
// (riding the same operativeIdBlocker core as the
// heartbeat, state, assignment-active, and
// assignment-claim doors), riding only the resolved
// canonical ids into finish. finish keeps its boolean
// contract for internal callers (coding-operatives and
// team-runtime ride it for a lease named by
// construction). Writer-set grading: every operative
// was created by OperativeRegistry.register with a
// randomUUID id and operatives are never deleted, and
// every lease was created by AssignmentLeases.claim
// with a randomUUID id for a registered operative (the
// FK ties it) and leases are never deleted, so gating
// phantom ids out phantoms out no stored record; the
// unfiltered registries still show every record.

function fresh(): { path: string; idleId: string; busyId: string; leaseId: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sam-assignment-finish-gate-"));
  const path = join(dir, "missions.db");
  const reg = new OperativeRegistry(path);
  const leases = new AssignmentLeases(path);
  let idleId = "";
  let busyId = "";
  let leaseId = "";
  try {
    const idle = reg.register({ name: "worker-idle", adapter: "codex", capabilities: ["deep-research-x"] });
    idleId = idle.id;
    const busy = reg.register({ name: "worker-busy", adapter: "codex", capabilities: ["coding"] });
    busyId = busy.id;
    reg.setState(busy.id, "available");
    const lease = leases.claim(busy.id, "task-alpha-x", Date.now(), 60_000);
    assert.ok(lease);
    leaseId = lease.id;
  } finally { leases.close(); reg.close(); }
  return { path, idleId, busyId, leaseId, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

function fullLeaseRegistry(path: string): string {
  const leases = new AssignmentLeases(path);
  try {
    return leases.leaseRegistry().map(l => l.id + " (operative \"" + l.operative_id + "\", generation " + l.generation + ", state \"" + l.state + "\")").join(", ");
  } finally { leases.close(); }
}

function fullOperativeRegistry(path: string): string {
  const reg = new OperativeRegistry(path);
  try {
    return reg.list().map(o => o.id + " (\"" + o.name + "\", state \"" + o.state + "\")").join(", ");
  } finally { reg.close(); }
}

test("assignment finish gate: an exact lease id reads no blocker and resolves in any state", () => {
  const f = fresh();
  const leases = new AssignmentLeases(f.path);
  try {
    const now = Date.now();
    assert.equal(leaseAssignmentFinishBlocker(leases, f.leaseId), null);
    const active = findLeaseForAssignmentFinish(leases, f.leaseId);
    assert.equal(active.id, f.leaseId);
    assert.equal(active.state, "active");
    // An expired lease is still a real lease: it resolves,
    // with its true state, at a later read.
    const later = leases.leaseRegistry(now + 120_000).find(l => l.id === f.leaseId);
    assert.equal(later!.state, "expired");
    // A completed lease resolves too.
    assert.equal(leases.finish(f.leaseId, f.busyId, 1, now), true);
    assert.equal(findLeaseForAssignmentFinish(leases, f.leaseId).state, "completed");
    assert.equal(leaseAssignmentFinishBlocker(leases, f.leaseId), null);
  } finally { leases.close(); f.cleanup(); }
});

test("assignment finish gate: an unknown lease id names the registry and never a task id", () => {
  const f = fresh();
  const leases = new AssignmentLeases(f.path);
  try {
    const refusal = leaseAssignmentFinishBlocker(leases, "nosuchlease");
    assert.equal(refusal, "Unknown lease \"nosuchlease\". Leases: " + fullLeaseRegistry(f.path));
    assert.ok(!refusal!.includes("task-alpha-x"));
    assert.throws(() => findLeaseForAssignmentFinish(leases, "nosuchlease"), /Unknown lease "nosuchlease"/);
  } finally { leases.close(); f.cleanup(); }
});

test("assignment finish gate: a folded real lease id refuses with the fold correction", () => {
  const f = fresh();
  const leases = new AssignmentLeases(f.path);
  try {
    const folded = f.leaseId.replace(/-/g, "").toUpperCase();
    assert.equal(
      leaseAssignmentFinishBlocker(leases, folded),
      "Unknown lease \"" + folded + "\". Leases: " + fullLeaseRegistry(f.path) + ". Did you mean \"" + f.leaseId + "\"?",
    );
    assert.throws(() => findLeaseForAssignmentFinish(leases, folded), new RegExp("Did you mean \"" + f.leaseId + "\""));
  } finally { leases.close(); f.cleanup(); }
});

test("assignment finish gate: an empty lease registry reads none", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-assignment-finish-gate-"));
  const leases = new AssignmentLeases(join(dir, "missions.db"));
  try {
    assert.equal(leaseAssignmentFinishBlocker(leases, "nosuchlease"), "Unknown lease \"nosuchlease\". Leases: none");
  } finally { leases.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("assignment finish gate: the operative side refuses a phantom and a fold, never a capability", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.equal(operativeAssignmentFinishBlocker(reg, f.idleId), null);
    assert.equal(operativeAssignmentFinishBlocker(reg, f.busyId), null);
    assert.equal(findOperativeForAssignmentFinish(reg, f.busyId).id, f.busyId);
    const refusal = operativeAssignmentFinishBlocker(reg, "nosuchoperative");
    assert.equal(refusal, "Unknown operative \"nosuchoperative\". Operatives: " + fullOperativeRegistry(f.path));
    assert.ok(!refusal!.includes("deep-research-x"));
    assert.ok(!refusal!.includes("coding"));
    const folded = f.busyId.replace(/-/g, "").toUpperCase();
    assert.equal(
      operativeAssignmentFinishBlocker(reg, folded),
      "Unknown operative \"" + folded + "\". Operatives: " + fullOperativeRegistry(f.path) + ". Did you mean \"" + f.busyId + "\"?",
    );
    assert.throws(() => findOperativeForAssignmentFinish(reg, folded), new RegExp("Did you mean \"" + f.busyId + "\""));
  } finally { reg.close(); f.cleanup(); }
});

test("assignment finish gate: the resolved ids finish the lease and the raw seam keeps its contract", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  const leases = new AssignmentLeases(f.path);
  try {
    const now = Date.now();
    const resolvedLease = findLeaseForAssignmentFinish(leases, f.leaseId).id;
    const resolvedBusy = findOperativeForAssignmentFinish(reg, f.busyId).id;
    // Past the gates, an exact lease + exact operative with a
    // wrong generation still reads false, now a true statement
    // about a real lease held by a real operative, as does an
    // exact lease named with the other real operative.
    assert.equal(leases.finish(resolvedLease, resolvedBusy, 99, now), false);
    assert.equal(leases.finish(resolvedLease, findOperativeForAssignmentFinish(reg, f.idleId).id, 1, now), false);
    assert.equal(leases.finish(resolvedLease, resolvedBusy, 1, now), true);
    // The raw seam keeps its boolean contract for internal
    // callers, and no stored record is phantomed out by the gates.
    assert.equal(leases.finish("nosuchlease", resolvedBusy, 1, now), false);
    assert.equal(leases.finish(resolvedLease, "nosuchoperative", 1, now), false);
    assert.equal(leases.leaseRegistry().length, 1);
    assert.equal(reg.list().length, 2);
  } finally { leases.close(); reg.close(); f.cleanup(); }
});
