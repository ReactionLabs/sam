import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  delegationStatusBlocker, findDelegationForStatus, getDelegation,
  type Delegation,
} from "./coding-operatives.js";

// The delegation gate for the delegate status door:
// `sam delegate status <id>` rode getDelegation directly
// with a raw id, so an unknown id - or a real delegation
// id typed folded (upper-case, or without its hyphens) -
// died on the bare "Unknown delegation: X", echoing the
// value but naming no registry and offering no fold
// correction, at the door the owner uses to read back a
// delegated coding job. The CLI door now resolves through
// delegationStatusBlocker / findDelegationForStatus (the
// ONE source over the delegation registry for this door):
// an exact delegation id OR an exact actionId (the
// approval card that proposed the job - getDelegation's
// own second lookup) in ANY state reads no blocker
// (status is a pure read, and a failed or cancelled job
// stays inspectable); anything else refuses with the
// value echoed and the delegations named as the registry,
// each described ONLY by id, actor, and status (a job's
// prompt, repo, branch, and summary never enter a
// refusal), plus a fold correction when exactly one
// delegation matches folded for case and separators on
// its id or its actionId. getDelegation keeps its null
// contract for internal callers - the seam stays as it
// is by design.

function record(id: string, extra: Partial<Delegation> = {}): Delegation {
  return {
    id, actionId: null, adapter: "codex", repo: "/secret/repo", branch: "sam/secret-branch",
    prompt: "secret owner prompt", actor: "sam", chatId: "chat-secret", operativeId: null,
    leaseId: null, status: "done", timeoutMs: 120000,
    createdAt: "2026-11-01T00:00:00.000Z", startedAt: "2026-11-01T00:00:01.000Z", finishedAt: "2026-11-01T00:01:00.000Z",
    exitCode: 0, timedOut: false, diffStat: null, testResult: null, worktree: null,
    summary: "secret summary", auth: { binEnv: "SAM_CODEX_BIN", keyEnv: "CODEX_API_KEY", key: "absent" },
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

const DONE_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const DONE_ACTION_ID = "cccccccc-3333-4333-8333-cccccccccccc";
const FAILED_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "sam-delegate-status-gate-"));
  seedRow(root, record(DONE_ID, { actionId: DONE_ACTION_ID }));
  seedRow(root, record(FAILED_ID, { status: "failed", summary: "secret failure summary" }));
  return root;
}

function fullRegistry(): string {
  return DONE_ID + " (actor \"sam\", status \"done\"), " + FAILED_ID + " (actor \"sam\", status \"failed\")";
}

test("delegate status gate: an exact done id reads no blocker and resolves", () => {
  const root = fresh();
  try {
    assert.equal(delegationStatusBlocker(root, DONE_ID), null);
    const target = findDelegationForStatus(root, DONE_ID);
    assert.equal(target.id, DONE_ID);
    assert.equal(target.status, "done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate status gate: an exact failed id reads no blocker - a failed job stays inspectable", () => {
  const root = fresh();
  try {
    assert.equal(delegationStatusBlocker(root, FAILED_ID), null);
    const target = findDelegationForStatus(root, FAILED_ID);
    assert.equal(target.id, FAILED_ID);
    assert.equal(target.status, "failed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate status gate: an exact action id reads no blocker and resolves to its delegation", () => {
  const root = fresh();
  try {
    assert.equal(delegationStatusBlocker(root, DONE_ACTION_ID), null);
    const target = findDelegationForStatus(root, DONE_ACTION_ID);
    assert.equal(target.id, DONE_ID);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate status gate: an unknown id refuses naming the full registry, with no prompt, repo, branch, or summary", () => {
  const root = fresh();
  try {
    const blocker = delegationStatusBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown delegation \"deadbeef-0000\". Delegations: " + fullRegistry());
    assert.throws(() => findDelegationForStatus(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret owner"), "no prompt enters a refusal");
    assert.ok(!(blocker as string).includes("secret/repo"), "no repo enters a refusal");
    assert.ok(!(blocker as string).includes("secret-branch"), "no branch enters a refusal");
    assert.ok(!(blocker as string).includes("secret summary"), "no summary enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate status gate: a folded id is refused with the correction, upper-case and without hyphens, on id and action id", () => {
  const root = fresh();
  try {
    const folded = DONE_ID.toUpperCase();
    const blocker = delegationStatusBlocker(root, folded);
    assert.equal(blocker, "Unknown delegation \"" + folded + "\". Delegations: " + fullRegistry() + ". Did you mean \"" + DONE_ID + "\"?");
    assert.throws(() => findDelegationForStatus(root, folded), new Error(blocker as string));
    const noHyphens = FAILED_ID.replace(/-/g, "");
    assert.ok((delegationStatusBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + FAILED_ID + "\"?"));
    const foldedAction = DONE_ACTION_ID.toUpperCase();
    assert.ok((delegationStatusBlocker(root, foldedAction) as string).endsWith("Did you mean \"" + DONE_ID + "\"?"), "a folded action id corrects to the canonical delegation id");
    assert.equal(delegationStatusBlocker(root, DONE_ID), null, "the folded attempts changed nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate status gate: an empty registry reads none, and getDelegation keeps its null contract", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-delegate-status-gate-"));
  try {
    assert.equal(delegationStatusBlocker(root, "nope"), "Unknown delegation \"nope\". Delegations: none");
    assert.equal(getDelegation(root, "nope"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
