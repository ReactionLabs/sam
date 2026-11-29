import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  cancelDelegation, delegationCancelBlocker, findDelegationForCancel, getDelegation,
  type Delegation,
} from "./coding-operatives.js";

// The delegation gate for the delegate cancel door:
// `sam delegate cancel <id>` rode getDelegation directly
// with a raw id in the CLI door itself, so an unknown id -
// or a real delegation id typed folded (upper-case, or
// without its hyphens) - died on the bare "Unknown
// delegation: X", echoing the value but naming no registry
// and offering no fold correction, at the door the owner
// uses to cancel a pending card or kill a running
// operative. The CLI door now resolves through
// delegationCancelBlocker / findDelegationForCancel (the
// ONE source over the delegation registry for this door):
// an exact delegation id OR an exact actionId (the
// approval card that proposed the job - getDelegation's
// own second lookup, and the cancel door's own working
// path, since it decides the pending card by that
// actionId) reads no blocker; anything else refuses with
// the value echoed and the delegations named as the
// registry, each described ONLY by id, actor, and status
// (a job's prompt, repo, branch, and summary never enter
// a refusal), plus a fold correction when exactly one
// delegation matches folded for case and separators on
// its id or its actionId. The gate is resolution only:
// cancelDelegation's own "Delegation is already <status>"
// line stays the ONE source for the terminal-state
// refusal, and getDelegation / cancelDelegation keep
// their contracts for internal callers - the seam stays
// as it is by design.

function record(id: string, extra: Partial<Delegation> = {}): Delegation {
  return {
    id, actionId: null, adapter: "codex", repo: "/secret/repo", branch: "sam/secret-branch",
    prompt: "secret owner prompt", actor: "sam", chatId: "chat-secret", operativeId: null,
    leaseId: null, status: "pending", timeoutMs: 120000,
    createdAt: "2026-11-01T00:00:00.000Z", startedAt: null, finishedAt: null,
    exitCode: null, timedOut: false, diffStat: null, testResult: null, worktree: null,
    summary: null, auth: { binEnv: "SAM_CODEX_BIN", keyEnv: "CODEX_API_KEY", key: "absent" },
    ...extra,
  };
}

function seedRow(root: string, item: Delegation): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "delegations.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS delegations (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    db.prepare("INSERT OR REPLACE INTO delegations (id, data) VALUES (?, ?)").run(item.id, JSON.stringify(item));
  } finally { db.close(); }
}

const PENDING_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const PENDING_ACTION_ID = "cccccccc-3333-4333-8333-cccccccccccc";
const RUNNING_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const DONE_ID = "dddddddd-4444-4444-8444-dddddddddddd";

function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "sam-delegate-cancel-gate-"));
  seedRow(root, record(PENDING_ID, { actionId: PENDING_ACTION_ID }));
  seedRow(root, record(RUNNING_ID, { status: "running", startedAt: "2026-11-01T00:00:01.000Z" }));
  seedRow(root, record(DONE_ID, { status: "done", summary: "secret summary", finishedAt: "2026-11-01T00:01:00.000Z" }));
  return root;
}

function fullRegistry(): string {
  return PENDING_ID + " (actor \"sam\", status \"pending\"), "
    + RUNNING_ID + " (actor \"sam\", status \"running\"), "
    + DONE_ID + " (actor \"sam\", status \"done\")";
}

test("delegate cancel gate: an exact pending id reads no blocker and resolves", () => {
  const root = fresh();
  try {
    assert.equal(delegationCancelBlocker(root, PENDING_ID), null);
    const target = findDelegationForCancel(root, PENDING_ID);
    assert.equal(target.id, PENDING_ID);
    assert.equal(target.status, "pending");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate cancel gate: an exact running id reads no blocker and resolves", () => {
  const root = fresh();
  try {
    assert.equal(delegationCancelBlocker(root, RUNNING_ID), null);
    const target = findDelegationForCancel(root, RUNNING_ID);
    assert.equal(target.id, RUNNING_ID);
    assert.equal(target.status, "running");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate cancel gate: an exact done id reads no blocker - the state refusal stays cancelDelegation's own line", () => {
  const root = fresh();
  try {
    assert.equal(delegationCancelBlocker(root, DONE_ID), null);
    assert.equal(findDelegationForCancel(root, DONE_ID).id, DONE_ID);
    assert.throws(() => cancelDelegation(root, DONE_ID), new Error("Delegation is already done"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate cancel gate: an exact action id reads no blocker and resolves to its delegation", () => {
  const root = fresh();
  try {
    assert.equal(delegationCancelBlocker(root, PENDING_ACTION_ID), null);
    const target = findDelegationForCancel(root, PENDING_ACTION_ID);
    assert.equal(target.id, PENDING_ID);
    assert.equal(target.actionId, PENDING_ACTION_ID);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate cancel gate: an unknown id refuses naming the full registry, with no prompt, repo, branch, or summary, and cancels nothing", () => {
  const root = fresh();
  try {
    const blocker = delegationCancelBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown delegation \"deadbeef-0000\". Delegations: " + fullRegistry());
    assert.throws(() => findDelegationForCancel(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret owner"), "no prompt enters a refusal");
    assert.ok(!(blocker as string).includes("secret/repo"), "no repo enters a refusal");
    assert.ok(!(blocker as string).includes("secret-branch"), "no branch enters a refusal");
    assert.ok(!(blocker as string).includes("secret summary"), "no summary enters a refusal");
    assert.equal(getDelegation(root, PENDING_ID)?.status, "pending", "the refused attempt cancelled nothing");
    assert.equal(getDelegation(root, RUNNING_ID)?.status, "running", "the refused attempt cancelled nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate cancel gate: a folded id is refused with the correction, upper-case and without hyphens, on id and action id", () => {
  const root = fresh();
  try {
    const folded = PENDING_ID.toUpperCase();
    const blocker = delegationCancelBlocker(root, folded);
    assert.equal(blocker, "Unknown delegation \"" + folded + "\". Delegations: " + fullRegistry() + ". Did you mean \"" + PENDING_ID + "\"?");
    assert.throws(() => findDelegationForCancel(root, folded), new Error(blocker as string));
    const noHyphens = RUNNING_ID.replace(/-/g, "");
    assert.ok((delegationCancelBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + RUNNING_ID + "\"?"));
    const foldedAction = PENDING_ACTION_ID.toUpperCase();
    assert.ok((delegationCancelBlocker(root, foldedAction) as string).endsWith("Did you mean \"" + PENDING_ID + "\"?"), "a folded action id corrects to the canonical delegation id");
    assert.equal(getDelegation(root, PENDING_ID)?.status, "pending", "the folded attempts cancelled nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate cancel gate: an empty registry reads none, and the internal contracts stay as they are", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-delegate-cancel-gate-"));
  try {
    assert.equal(delegationCancelBlocker(root, "nope"), "Unknown delegation \"nope\". Delegations: none");
    assert.equal(getDelegation(root, "nope"), null);
    assert.throws(() => cancelDelegation(root, "nope"), new Error("Unknown delegation: nope"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
