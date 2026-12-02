import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperativeRegistry, findOperativeForAssignmentClaim, operativeAssignmentClaimBlocker } from "./operatives.js";
import { AssignmentLeases } from "./assignment-leases.js";

// The operative gate for the assignment claim door
// (refusal-class sweep, 2026-12-02): `sam assignment
// claim <operative-id> <task-id>` opened the operative
// registry and closed it unused, then rode
// AssignmentLeases.claim with a raw id, and that seam
// answers an unknown id with undefined by contract (the
// operative SELECT matches no row), so a phantom id,
// every folded form of a real operative id, and a real
// operative that is simply offline all threw the one
// line "No lease granted: operative unavailable, at
// capacity, or task already claimed" and exited 1,
// byte-identical (scratch proof 2026-12-02: all three
// identical; live proof the same run: the live registry
// is genuinely empty and a phantom claim still threw
// the generic line), at the door the owner uses to
// grant one operative a lease by hand. The CLI door now
// resolves the id FIRST through
// operativeAssignmentClaimBlocker /
// findOperativeForAssignmentClaim in operatives.ts
// (the operative registry's ONE source for this door,
// riding the same operativeIdBlocker core as the
// heartbeat, state, and assignment-active doors) and
// rides only the resolved canonical id into claim; the
// gate runs before the leases store is opened, so a
// refused claim creates no lease. claim keeps its
// undefined contract for internal callers
// (coding-operatives and team-runtime ride it for an
// operative named by construction). Writer-set grading:
// every operative in the registry was created by
// OperativeRegistry.register with a randomUUID id,
// operatives are never deleted, and leases are written
// only by claim for an operative named by construction
// (the FK ties every stored lease to a registered
// operative), so gating phantom ids out phantoms out no
// stored record; the unfiltered registry still shows
// every record.

function fresh(): { path: string; idleId: string; busyId: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sam-assignment-claim-gate-"));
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

test("assignment claim gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.equal(operativeAssignmentClaimBlocker(reg, f.idleId), null);
    assert.equal(operativeAssignmentClaimBlocker(reg, f.busyId), null);
    assert.equal(findOperativeForAssignmentClaim(reg, f.idleId).id, f.idleId);
    assert.equal(findOperativeForAssignmentClaim(reg, f.busyId).state, "available");
  } finally { reg.close(); f.cleanup(); }
});

test("assignment claim gate: an unknown id names the registry and never a capability", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const refusal = operativeAssignmentClaimBlocker(reg, "nosuchoperative");
    assert.equal(refusal, "Unknown operative \"nosuchoperative\". Operatives: " + fullRegistry(f.path));
    assert.ok(!refusal!.includes("deep-research-x"));
    assert.ok(!refusal!.includes("coding"));
    assert.throws(() => findOperativeForAssignmentClaim(reg, "nosuchoperative"), /Unknown operative "nosuchoperative"/);
  } finally { reg.close(); f.cleanup(); }
});

test("assignment claim gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const folded = f.busyId.replace(/-/g, "").toUpperCase();
    assert.equal(
      operativeAssignmentClaimBlocker(reg, folded),
      "Unknown operative \"" + folded + "\". Operatives: " + fullRegistry(f.path) + ". Did you mean \"" + f.busyId + "\"?",
    );
    assert.throws(() => findOperativeForAssignmentClaim(reg, folded), new RegExp("Did you mean \"" + f.busyId + "\""));
  } finally { reg.close(); f.cleanup(); }
});

test("assignment claim gate: an empty registry reads none", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-assignment-claim-gate-"));
  const reg = new OperativeRegistry(join(dir, "missions.db"));
  try {
    assert.equal(operativeAssignmentClaimBlocker(reg, "nosuchoperative"), "Unknown operative \"nosuchoperative\". Operatives: none");
  } finally { reg.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("assignment claim gate: the resolved id claims its lease and the raw seam keeps its contract", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  const leases = new AssignmentLeases(f.path);
  try {
    const now = Date.now();
    // Past the gate, the resolved canonical id claims and reads
    // the lease back, and an exact id for a real operative that
    // is not available still reads undefined past the gate, now
    // a true statement about a real operative.
    const resolvedBusy = findOperativeForAssignmentClaim(reg, f.busyId).id;
    const lease = leases.claim(resolvedBusy, "task-alpha", now, 60_000);
    assert.ok(lease);
    assert.deepEqual(leases.active(resolvedBusy, now).map(l => l.id), [lease.id]);
    assert.equal(leases.claim(findOperativeForAssignmentClaim(reg, f.idleId).id, "task-beta", now, 60_000), undefined);
    // The raw seam keeps its undefined contract for internal
    // callers, and no stored record is phantomed out by the gate.
    assert.equal(leases.claim("nosuchoperative", "task-gamma", now, 60_000), undefined);
    assert.equal(reg.list().length, 2);
  } finally { leases.close(); reg.close(); f.cleanup(); }
});
