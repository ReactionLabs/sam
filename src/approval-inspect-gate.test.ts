import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { MissionStore } from "./storage.js";
import { ApprovalStore, approvalInspectBlocker, findApprovalForInspect } from "./approvals.js";

// The approval gate for the approval inspect door:
// `sam approval inspect <id>` rode ApprovalStore.get
// directly with a raw id in the CLI door itself, so an
// unknown id - or a real approval id typed folded
// (upper-case, or without its hyphens) - died on the bare
// "Approval not found: X", echoing the value but naming
// no registry and offering no fold correction, at the
// door the owner uses to read back one action-bound
// approval. The CLI door now resolves through
// approvalInspectBlocker / findApprovalForInspect (the
// ONE source over the approvals registry for this door,
// the blocker taking the registry list in the
// missionCodeBlocker shape for DB stores): an exact id
// in ANY state reads no blocker (inspect is a pure read,
// and a consumed or denied approval stays inspectable);
// anything else refuses with the value echoed and the
// approvals named as the registry, each described ONLY
// by id, risk, and status (an approval's action_digest
// is a hash of the owner's action and never enters a
// refusal), plus a fold correction when exactly one
// approval id matches folded for case and separators.
// ApprovalStore.get keeps its undefined contract for
// internal callers - the seam stays as it is by design.

interface Seeded {
  dir: string;
  db: ReturnType<typeof openDatabase>;
  missions: MissionStore;
  store: ApprovalStore;
  pendingId: string;
  consumedId: string;
  digest: string;
}

function seed(): Seeded {
  const dir = mkdtempSync(join(tmpdir(), "sam-approval-inspect-gate-"));
  const path = join(dir, "mission.db");
  const missions = new MissionStore(path);
  const db = openDatabase(path);
  const store = new ApprovalStore(db);
  const mission = missions.create("Safe test");
  const pending = store.request(mission.id, "LOCAL_WRITE", { tool: "fs.write", args: { path: "/secret/place" } }, 1000, 60000);
  const consumed = store.request(mission.id, "FINANCIAL", { tool: "pay.invoice" }, 1001, 60000);
  store.decide(consumed.id, "owner", true, 1100);
  missions.transition(mission.code, "PLANNING");
  missions.transition(mission.code, "READY");
  missions.transition(mission.code, "RUNNING");
  assert.equal(store.consume(consumed.id, mission.id, "FINANCIAL", { tool: "pay.invoice" }, 1200), true);
  return { dir, db, missions, store, pendingId: pending.id, consumedId: consumed.id, digest: pending.action_digest };
}

function cleanup(s: Seeded): void {
  s.db.close(); s.missions.close();
  rmSync(s.dir, { recursive: true, force: true });
}

function fullRegistry(s: Seeded): string {
  return s.pendingId + " (risk \"LOCAL_WRITE\", status \"PENDING\"), " + s.consumedId + " (risk \"FINANCIAL\", status \"CONSUMED\")";
}

test("approval inspect gate: an exact pending id reads no blocker and resolves", () => {
  const s = seed();
  try {
    assert.equal(approvalInspectBlocker(s.store.listAll(), s.pendingId), null);
    const target = findApprovalForInspect(s.store, s.pendingId);
    assert.equal(target.id, s.pendingId);
    assert.equal(target.status, "PENDING");
  } finally { cleanup(s); }
});

test("approval inspect gate: an exact consumed id reads no blocker - a consumed approval stays inspectable", () => {
  const s = seed();
  try {
    assert.equal(approvalInspectBlocker(s.store.listAll(), s.consumedId), null);
    const target = findApprovalForInspect(s.store, s.consumedId);
    assert.equal(target.id, s.consumedId);
    assert.equal(target.status, "CONSUMED");
  } finally { cleanup(s); }
});

test("approval inspect gate: an unknown id refuses naming the full registry, with no action digest", () => {
  const s = seed();
  try {
    const blocker = approvalInspectBlocker(s.store.listAll(), "deadbeef-0000");
    assert.equal(blocker, "Unknown approval \"deadbeef-0000\". Approvals: " + fullRegistry(s));
    assert.throws(() => findApprovalForInspect(s.store, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes(s.digest), "no action digest enters a refusal");
    assert.ok(!(blocker as string).includes("secret"), "no action content enters a refusal");
  } finally { cleanup(s); }
});

test("approval inspect gate: a folded id is refused with the correction, upper-case and without hyphens", () => {
  const s = seed();
  try {
    const folded = s.pendingId.toUpperCase();
    const blocker = approvalInspectBlocker(s.store.listAll(), folded);
    assert.equal(blocker, "Unknown approval \"" + folded + "\". Approvals: " + fullRegistry(s) + ". Did you mean \"" + s.pendingId + "\"?");
    assert.throws(() => findApprovalForInspect(s.store, folded), new Error(blocker as string));
    const noHyphens = s.consumedId.replace(/-/g, "");
    assert.ok((approvalInspectBlocker(s.store.listAll(), noHyphens) as string).endsWith("Did you mean \"" + s.consumedId + "\"?"));
    assert.equal(approvalInspectBlocker(s.store.listAll(), s.pendingId), null, "the folded attempts changed nothing");
  } finally { cleanup(s); }
});

test("approval inspect gate: an empty registry reads none, and get keeps its undefined contract", () => {
  const dir = mkdtempSync(join(tmpdir(), "sam-approval-inspect-gate-"));
  const path = join(dir, "mission.db");
  const missions = new MissionStore(path);
  const db = openDatabase(path);
  try {
    const store = new ApprovalStore(db);
    assert.equal(approvalInspectBlocker(store.listAll(), "nope"), "Unknown approval \"nope\". Approvals: none");
    assert.equal(store.get("nope"), undefined);
  } finally { db.close(); missions.close(); rmSync(dir, { recursive: true, force: true }); }
});
