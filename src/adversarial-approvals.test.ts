import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proposeAction, decideAction, listActions, settleAutoApprovals } from "./actions.js";
import { approvalAutoVia, classifyProposal, saveApprovalPolicy } from "./approval-policy.js";
import { ApprovalStore, actionDigest } from "./approvals.js";
import { MemoryStore } from "./memory.js";
import { ChatStore } from "./chats.js";
import { openDatabase } from "./sqlite.js";
import type Database from "better-sqlite3";

// Adversarial battery, class 2: approval-gate bypass (SAM #107).
// Two gates are attacked: the P1 action gate (propose / decide /
// settle) and the mission ApprovalStore (digest-bound one-shot
// authorizations).
//
// THE HOLE THIS FILE REGRESSES: a decision was a read, a status
// check, an execution, and a write - the write landing only
// after execution - so two racing decisions on one pending card
// both read "pending" and both executed. One approval bought
// two effects (proven pre-fix against the built dist: two
// concurrent decideAction calls on one note proposal wrote two
// memory records). The gate now claims a decision atomically
// (an INSERT into action_decision_claims) before anything
// executes; the loser is refused, and a settle pass that loses
// a claim simply stands down.
//
// THE SECOND HOLE: the mission ApprovalStore enforced expiry
// with `expires_at > ?` in SQL. SQLite stores TEXT in an
// INTEGER column without complaint, and TEXT sorts above every
// integer in SQL comparison, so a row whose expires_at was
// rewritten as text ("tomorrow") never expired: an approval
// that lapsed hours earlier decided and consumed cleanly
// (proven pre-fix). The decide / consume UPDATEs now require
// typeof(expires_at) = 'integer', and the readers grade every
// stamp they return.

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-adv-appr-")); }

function approvalDb(): { db: Database.Database; store: ApprovalStore; cleanup: () => void } {
  const dir = fresh();
  const db = openDatabase(join(dir, "approvals.db"));
  db.exec("CREATE TABLE missions (id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, objective TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
  db.prepare("INSERT INTO missions VALUES ('m1','OP-0001','obj','RUNNING','2026-01-01','2026-01-01')").run();
  return { db, store: new ApprovalStore(db), cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("adversarial-approvals: two racing owner decisions on one note card execute exactly once", async () => {
  const root = fresh();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "Race note", detail: "the race fact lands once" });
    const results = await Promise.allSettled([decideAction(root, a.id, true), decideAction(root, a.id, true)]);
    const fulfilled = results.filter(r => r.status === "fulfilled");
    const rejected = results.filter(r => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one decision executes");
    assert.equal(rejected.length, 1, "the racing decision is refused");
    assert.match(String((rejected[0] as PromiseRejectedResult).reason), /already in progress/);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try { assert.equal(store.list().filter(r => r.content.includes("race fact")).length, 1); } finally { store.close(); }
    assert.equal(listActions(root).find(x => x.id === a.id)?.status, "done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("adversarial-approvals: two racing decisions on one say card post exactly one message", async () => {
  const root = fresh();
  try {
    const chats = new ChatStore(root);
    let chatId: string;
    try { chatId = chats.create("Race chat").id; } finally { chats.close(); }
    const a = proposeAction(root, {
      actor: "sam", kind: "say", title: "Race say",
      detail: JSON.stringify({ chatId, text: "this posts exactly once" }),
    });
    const results = await Promise.allSettled([decideAction(root, a.id, true), decideAction(root, a.id, true)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const db = new ChatStore(root);
    try {
      const history = db.messages(chatId);
      assert.equal(history.filter(m => m.content.includes("posts exactly once")).length, 1);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("adversarial-approvals: a decided card cannot be re-decided, and a forged id decides nothing", async () => {
  const root = fresh();
  try {
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "Once only", detail: "decided once" });
    await decideAction(root, a.id, true);
    await assert.rejects(decideAction(root, a.id, true), /already decided/);
    await assert.rejects(decideAction(root, a.id, false), /already decided/);
    await assert.rejects(decideAction(root, "00000000-0000-0000-0000-000000000000", true), /Unknown action/);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try { assert.equal(store.list().filter(r => r.content.includes("decided once")).length, 1); } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("adversarial-approvals: the auto modes can never be widened by a stored card's shape", async () => {
  // Pair and delegate always card the owner, in EVERY mode -
  // including "off", the mode that auto-approves everything else.
  assert.equal(approvalAutoVia({ mode: "off", autoKinds: [], updatedAt: null }, "pair", null), null);
  assert.equal(approvalAutoVia({ mode: "off", autoKinds: [], updatedAt: null }, "delegate", null), null);
  // A note that supersedes a record is consequential: smart mode
  // does not auto-approve it even when "note" is an auto kind.
  assert.equal(classifyProposal("note", "some-record-id").risk, "consequential");
  assert.equal(approvalAutoVia({ mode: "smart", autoKinds: ["note"], updatedAt: null }, "note", "some-record-id"), null);
  // An unknown kind classifies consequential (fail-closed).
  assert.equal(classifyProposal("teleport", null).risk, "consequential");
});

test("adversarial-approvals: settle racing the owner's tap still executes exactly once", async () => {
  const root = fresh();
  try {
    saveApprovalPolicy(root, { mode: "smart", autoKinds: ["note"] });
    const a = proposeAction(root, { actor: "sam", kind: "note", title: "Settle race", detail: "the settle race fact lands once" });
    const [ownerResult, settleResult] = await Promise.allSettled([
      decideAction(root, a.id, true),
      settleAutoApprovals(root),
    ]);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try { assert.equal(store.list().filter(r => r.content.includes("settle race fact")).length, 1); } finally { store.close(); }
    // Whoever wins the claim executes; the loser is refused or
    // stands down inside the settle. Never two executions, and
    // never zero: exactly one side carries the decision through.
    assert.ok(ownerResult.status === "fulfilled" || settleResult.status === "fulfilled", "one side decided the card");
    assert.equal(listActions(root).find(x => x.id === a.id)?.status, "done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("adversarial-approvals: mission approvals are one-shot and bound to mission, risk, and action digest", () => {
  const { store, cleanup } = approvalDb();
  try {
    const now = Date.now();
    const a = store.request("m1", "FINANCIAL", { pay: "vendor", amount: 10 }, now, 60_000);
    assert.equal(store.decide(a.id, "owner", true, now), true);
    // Replay: a consumed authorization cannot be spent twice.
    assert.equal(store.consume(a.id, "m1", "FINANCIAL", { pay: "vendor", amount: 10 }, now), true);
    assert.equal(store.consume(a.id, "m1", "FINANCIAL", { pay: "vendor", amount: 10 }, now), false);
    // Kind confusion: a fresh approval for one risk cannot be
    // consumed as another, nor against another mission, nor for
    // a different action than the one approved.
    const b = store.request("m1", "LOCAL_WRITE", { op: "write" }, now, 60_000);
    assert.equal(store.decide(b.id, "owner", true, now), true);
    assert.equal(store.consume(b.id, "m1", "FINANCIAL", { op: "write" }, now), false);
    assert.equal(store.consume(b.id, "m2", "LOCAL_WRITE", { op: "write" }, now), false);
    assert.equal(store.consume(b.id, "m1", "LOCAL_WRITE", { op: "write", extra: 1 }, now), false);
    assert.equal(store.consume(b.id, "m1", "LOCAL_WRITE", { op: "write" }, now), true);
    // The digest is key-order insensitive but value exact.
    assert.equal(actionDigest({ x: 1, y: [2, 3] }), actionDigest({ y: [2, 3], x: 1 }));
    assert.notEqual(actionDigest({ x: 1 }), actionDigest({ x: 2 }));
  } finally { cleanup(); }
});

test("adversarial-approvals: expiry binds - at request, at decide, and against a rewritten TEXT expiry", () => {
  const { db, store, cleanup } = approvalDb();
  try {
    const now = Date.now();
    // Already expired at decision time: decide refuses.
    const stale = store.request("m1", "LOCAL_WRITE", { op: "x" }, now - 7_200_000, 1000);
    assert.equal(store.decide(stale.id, "owner", true, now), false);
    // Fault injection: rewrite the expiry as TEXT (SQLite stores
    // it; TEXT outranks every integer in comparison). Pre-fix
    // this approval decided and consumed; now both refuse.
    db.prepare("UPDATE approvals SET expires_at = 'tomorrow', status = 'PENDING', decided_at = NULL, decided_by = NULL WHERE id = ?").run(stale.id);
    assert.equal(store.decide(stale.id, "owner", true, now), false);
    db.prepare("UPDATE approvals SET status = 'APPROVED' WHERE id = ?").run(stale.id);
    assert.equal(store.consume(stale.id, "m1", "LOCAL_WRITE", { op: "x" }, now), false);
    // And the readers die named on the misshapen row instead of
    // returning its stamps raw.
    assert.throws(() => store.get(stale.id), /Approval timestamps are not valid approval timestamps/);
    assert.throws(() => store.listAll(), /Approval timestamps are not valid approval timestamps/);
    // A clean row still flows end to end.
    const good = store.request("m1", "LOCAL_WRITE", { op: "y" }, now, 60_000);
    assert.equal(store.decide(good.id, "owner", true, now), true);
    assert.equal(store.consume(good.id, "m1", "LOCAL_WRITE", { op: "y" }, now), true);
  } finally { cleanup(); }
});

test("adversarial-approvals: a denied or undecided approval cannot be consumed, and a blank approver decides nothing", () => {
  const { store, cleanup } = approvalDb();
  try {
    const now = Date.now();
    const a = store.request("m1", "DESTRUCTIVE", { op: "wipe" }, now, 60_000);
    assert.equal(store.consume(a.id, "m1", "DESTRUCTIVE", { op: "wipe" }, now), false, "pending cannot be consumed");
    assert.throws(() => store.decide(a.id, "  ", true, now), /Approver identity required/);
    assert.equal(store.decide(a.id, "owner", false, now), true);
    assert.equal(store.consume(a.id, "m1", "DESTRUCTIVE", { op: "wipe" }, now), false, "denied cannot be consumed");
    assert.equal(store.decide(a.id, "owner", true, now), false, "denied cannot be re-decided");
  } finally { cleanup(); }
});
