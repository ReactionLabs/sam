import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { assessDelivery, deliveryListBlocker, findDeliveriesForList, readDeliveryLedger } from "./worthiness.js";

// The read gate for the deliveries list door: the sibling
// filter doors on this census (episodes list --profile,
// actions list --actor, activity --actor) resolve a GIVEN
// name through their registry's ONE source before reading,
// but `sam deliveries list --profile <name>` filtered
// readDeliveryLedger's rows in the CLI door itself with a
// raw name, so an unknown or folded profile read as a
// silent empty list with exit 0 - byte-identical to a
// registered profile the worthiness gate genuinely never
// judged a delivery for (live proof 2026-11-30: the live
// ledger's 18 entries all sit under sam, while DIP,
// nosuchprofile, "Second Shift", and the exact registered
// trading all printed []). The door now resolves a GIVEN
// --profile FIRST through deliveryListBlocker /
// findDeliveriesForList; no --profile still lists every
// profile. The ledger's writer set IS the profile registry
// alone (assessDelivery is called only with a heartbeat
// job's or an open loop's profile), so the ledger's fixed
// system actors from the activity gate (owner, operator)
// earn NO exemption here. readDeliveryLedger keeps its
// permissive contract for internal callers (they name
// their profile by construction, or not at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-deliveries-list-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function plant(root: string, profile: string, text: string): void {
  assessDelivery(root, { profile, kind: "heartbeat", text });
}

test("deliveries list gate: sam and a registered profile read no blocker, and no profile lists every profile's entries", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "Core stack note for the gate.");
    plant(root, "second-shift", "Shift stack note for the gate.");
    assert.equal(deliveryListBlocker(root, "sam"), null);
    assert.equal(deliveryListBlocker(root, "second-shift"), null);
    assert.equal(findDeliveriesForList(root, "sam").length, 1);
    assert.equal(findDeliveriesForList(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deliveries list gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = deliveryListBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in deliveries list filter. Valid profiles: sam, second-shift");
    assert.throws(() => findDeliveriesForList(root, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deliveries list gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const foldedWords = deliveryListBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in deliveries list filter. Valid profiles: sam, dip, second-shift. Did you mean \"second-shift\"?");
    const foldedCase = deliveryListBlocker(root, "DIP");
    assert.equal(foldedCase, "Unknown profile \"DIP\" in deliveries list filter. Valid profiles: sam, dip, second-shift. Did you mean \"dip\"?");
    assert.throws(() => findDeliveriesForList(root, "DIP"), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deliveries list gate: the activity ledger's system actors refuse here - the delivery ledger's writers are profiles alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.match(deliveryListBlocker(root, "owner") as string, /^Unknown profile "owner" in deliveries list filter\. Valid profiles: sam, second-shift$/);
    assert.match(deliveryListBlocker(root, "operator") as string, /^Unknown profile "operator" in deliveries list filter\. Valid profiles: sam, second-shift$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deliveries list gate: a profile's entries read back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "Core stack note for the gate.");
    plant(root, "second-shift", "Shift stack note for the gate.");
    const scoped = findDeliveriesForList(root, "second-shift");
    assert.equal(scoped.length, 1);
    assert.match(scoped[0].preview, /Shift stack note/);
    assert.equal(findDeliveriesForList(root, "sam").length, 1);
    // A registered profile with no assessments reads a true empty list.
    register(root, "trading");
    assert.deepEqual(findDeliveriesForList(root, "trading"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deliveries list gate: a refused list creates no delivery ledger and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findDeliveriesForList(root, "Second Shift"));
    assert.equal(existsSync(join(root, ".sam", "delivery-ledger.jsonl")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("deliveries list gate: readDeliveryLedger keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    plant(root, "sam", "Core stack note for the gate.");
    assert.equal(readDeliveryLedger(root, 100).length, 1);
    assert.deepEqual(readDeliveryLedger(root, 100).filter(e => e.profile === "nosuchprofile"), []);
    assert.deepEqual(readDeliveryLedger(root, 100).filter(e => e.profile === "Second Shift"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
