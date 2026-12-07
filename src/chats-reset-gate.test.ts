import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatResetBlocker, findChatForReset } from "./chats.js";
import { resetChatTurn } from "./chat-queue.js";
import { turnGeneration } from "./turn-control.js";

// The chat gate for the chats reset door (refusal-class
// sweep, 2026-11-29): `sam chats reset <id>` rode
// resetChatTurn directly with a raw id, and
// resetChatTurn never checks that the chat exists - it
// bumps the turn generation, aborts in-flight requests,
// deletes the claim, and cancels queued rows for
// whatever string it is given, then reports the counts
// - so an unknown id, or a real chat id typed folded
// (upper-case, or without its hyphens), printed the
// quiet no-op result (wasActive:false,
// cancelledQueued:0) and exited 0. Reset is the
// owner's emergency stop, so the miss is worse than a
// bare error: a folded id read as a SUCCESSFUL stop
// while the real chat's turn, if one was running, kept
// running untouched - and the seam was not even
// side-effect free on a miss, because the generation
// bump inserted a turn_state row for the bogus id. A
// wrong id and an idle chat were indistinguishable at
// this door. The CLI door now resolves FIRST through
// chatResetBlocker / findChatForReset, this door's
// names over the chat registry's ONE source (the
// shared chatRegistryBlocker in chats.ts, the same
// source the show, read, resume, and send doors ride,
// so the chats doors can never drift): an exact id in
// ANY state reads no blocker (resolution only - what
// reset does with a resolved chat, including the quiet
// no-op for an idle one, stays resetChatTurn's own
// behavior); anything else refuses before any
// generation is bumped, any request is aborted, any
// claim is touched, or any queue row is cancelled,
// with the value echoed and the chats named as the
// registry, each described ONLY by id, profile, and
// state (a chat's title and message content never
// enter a refusal), plus a fold correction when
// exactly one chat id matches folded for case and
// separators. resetChatTurn keeps its contract for
// internal callers (the dashboard Reset POST
// constructs its id from the selected chat) - the
// seam stays permissive by design.

function fresh(): { root: string; plainId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-reset-gate-"));
  const db = new ChatStore(root);
  let plainId = "";
  let archivedId = "";
  try {
    const plain = db.create("secret plain title", "second-shift");
    plainId = plain.id;
    db.add(plain.id, "user", "secret message content");
    const archived = db.create("secret archived title");
    archivedId = archived.id;
    db.add(archived.id, "user", "secret archived ask");
    db.archive(archived.id, true);
  } finally { db.close(); }
  return { root, plainId, archivedId };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function ledgerKinds(root: string): string[] {
  const file = join(root, ".sam", "activity.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map(raw => (JSON.parse(raw) as { kind: string }).kind);
}

test("chats reset gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, archivedId } = fresh();
  try {
    assert.equal(chatResetBlocker(root, plainId), null);
    assert.equal(findChatForReset(root, plainId).id, plainId);
    assert.equal(chatResetBlocker(root, archivedId), null);
    const archived = findChatForReset(root, archivedId);
    assert.equal(archived.id, archivedId);
    assert.equal(archived.archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats reset gate: an unknown id refuses naming the registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatResetBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + fullRegistry(root));
    assert.throws(() => findChatForReset(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret message"), "no message content enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats reset gate: a folded id refuses with the fold correction", () => {
  const { root, plainId } = fresh();
  try {
    const upper = plainId.toUpperCase();
    const blocker = chatResetBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?");
    assert.throws(() => findChatForReset(root, upper), new Error(blocker as string));
    const bare = plainId.replace(/-/g, "");
    const bareBlocker = chatResetBlocker(root, bare);
    assert.ok((bareBlocker as string).endsWith(". Did you mean \"" + plainId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats reset gate: a refused reset changes nothing - no generation bumped, no reset ledgered, no message posted", () => {
  const { root, plainId } = fresh();
  try {
    assert.notEqual(chatResetBlocker(root, plainId.toUpperCase()), null);
    assert.notEqual(chatResetBlocker(root, "deadbeef-0000"), null);
    // The pre-gate seam bumped a turn_state row into
    // existence for any string it was handed; the gate's
    // refusals are pure reads, so no generation exists
    // for the bogus or folded spellings, and the real
    // chat's generation is untouched.
    assert.equal(turnGeneration(root, "deadbeef-0000"), 0, "no turn_state row for the unknown id");
    assert.equal(turnGeneration(root, plainId.toUpperCase()), 0, "no turn_state row for the folded spelling");
    assert.equal(turnGeneration(root, plainId), 0, "the real chat's generation was not bumped by a refused reset");
    const db = new ChatStore(root);
    try {
      assert.equal(db.messages(plainId).length, 1, "no reset status message was posted");
    } finally { db.close(); }
    assert.ok(!ledgerKinds(root).includes("turn-reset"), "a refusal at the door ledgers no turn-reset line");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats reset gate: the resolved id rides the seam - an idle chat reads its own quiet no-op, distinct from a refusal", () => {
  const { root, plainId } = fresh();
  try {
    const resolved = findChatForReset(root, plainId);
    const result = resetChatTurn(root, resolved.id);
    assert.deepEqual(result, { wasActive: false, ranForMs: null, cancelledQueued: 0, abortedRequests: 0 },
      "a resolved idle chat keeps resetChatTurn's own quiet answer - the gate is resolution only");
    assert.equal(turnGeneration(root, plainId), 1, "the resolved reset did bump the real chat's generation, as the seam does");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats reset gate: resetChatTurn keeps its bare contract for internal callers", () => {
  const { root } = fresh();
  try {
    // The dashboard Reset POST rides the seam with an id
    // it constructs from the selected chat; the seam's
    // permissive shape is unchanged by the door's gate.
    const result = resetChatTurn(root, "deadbeef-0000");
    assert.deepEqual(result, { wasActive: false, ranForMs: null, cancelledQueued: 0, abortedRequests: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats reset gate: an empty registry and a non-string value refuse plainly", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-reset-gate-empty-"));
  try {
    assert.equal(chatResetBlocker(root, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    const { root: full } = fresh();
    try {
      assert.ok((chatResetBlocker(full, 42) as string).startsWith("Unknown chat \"42\". Chats: "), "a non-string value refuses naming the registry");
    } finally { rmSync(full, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
