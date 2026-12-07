import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatSendBlocker, findChatForSend } from "./chats.js";
import { runChatTurn } from "./agent-turn.js";

// The chat gate for the chats send door (refusal-class
// sweep, 2026-11-29): `sam chats send <id> <message>`
// rode runChatTurn directly with a raw id, and
// runChatTurn resolves the chat deep in its seam (the
// history read, after route resolution), so an unknown
// id - or a real chat id typed folded (upper-case, or
// without its hyphens) - died on the bare "Chat not
// found", echoing not even the value, naming no registry
// and offering no fold correction, at the door the owner
// uses to run a turn from the terminal. Send is the
// chats family's first WRITE door in the census: a miss
// is not a failed read, it is a turn that starts against
// nothing - and because a thrown turn ledgers a
// turn-failed line, a typo at this door also polluted
// the failure count the owner reads. The CLI door now
// resolves FIRST through chatSendBlocker /
// findChatForSend, this door's names over the chat
// registry's ONE source (the shared chatRegistryBlocker
// in chats.ts, the same source the show, read, and
// resume doors ride, so the chats doors can never
// drift): an exact id in ANY state reads no blocker
// (resolution only - what a turn does with a resolved
// chat stays runChatTurn's own behavior); anything else
// refuses before any turn runs, any model call is
// spent, any message is stored, or any turn-failed line
// is ledgered, with the value echoed and the chats named
// as the registry, each described ONLY by id, profile,
// and state (a chat's title, its message content, and
// the message the owner tried to send never enter a
// refusal), plus a fold correction when exactly one
// chat id matches folded for case and separators.
// runChatTurn keeps its contract for internal callers
// (every surface constructs its chat ids) - the seam
// stays permissive by design.

function fresh(): { root: string; plainId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-send-gate-"));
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

test("chats send gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, archivedId } = fresh();
  try {
    assert.equal(chatSendBlocker(root, plainId), null);
    assert.equal(findChatForSend(root, plainId).id, plainId);
    assert.equal(chatSendBlocker(root, archivedId), null);
    const archived = findChatForSend(root, archivedId);
    assert.equal(archived.id, archivedId);
    assert.equal(archived.archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats send gate: an unknown id refuses naming the registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatSendBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + fullRegistry(root));
    assert.throws(() => findChatForSend(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret message"), "no message content enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats send gate: a folded id refuses with the fold correction", () => {
  const { root, plainId } = fresh();
  try {
    const upper = plainId.toUpperCase();
    const blocker = chatSendBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?");
    assert.throws(() => findChatForSend(root, upper), new Error(blocker as string));
    const bare = plainId.replace(/-/g, "");
    const bareBlocker = chatSendBlocker(root, bare);
    assert.ok((bareBlocker as string).endsWith(". Did you mean \"" + plainId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats send gate: a refused send runs nothing - no message stored, no turn-failed line ledgered", () => {
  const { root, plainId } = fresh();
  try {
    assert.notEqual(chatSendBlocker(root, plainId.toUpperCase()), null);
    assert.notEqual(chatSendBlocker(root, "deadbeef-0000"), null);
    const db = new ChatStore(root);
    try {
      assert.equal(db.messages(plainId).length, 1, "the refused sends appended no message");
    } finally { db.close(); }
    assert.ok(!ledgerKinds(root).includes("turn-failed"), "a refusal at the door ledgers no turn-failed line");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats send gate: the resolved id rides the seam - the turn is reached, not the bare Chat not found", async () => {
  const { root, plainId } = fresh();
  try {
    const resolved = findChatForSend(root, plainId);
    // The scratch install has no model configured, so a turn
    // that passes the gate dies on the route check - proof it
    // reached runChatTurn's seam as a real chat. Before the
    // gate, the same call on an unknown or folded id died on
    // the bare "Chat not found" from the history read.
    await assert.rejects(() => runChatTurn(root, resolved.id, "secret attempted send"), /Model not configured/);
    const db = new ChatStore(root);
    try {
      assert.equal(db.messages(plainId).length, 1, "the unconfigured turn stored nothing");
      assert.ok(!db.messages(plainId).some(m => m.content.includes("secret attempted send")), "the attempted message never landed");
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats send gate: an empty registry and a non-string value refuse plainly", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-send-gate-empty-"));
  try {
    assert.equal(chatSendBlocker(root, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    const { root: full } = fresh();
    try {
      assert.ok((chatSendBlocker(full, 42) as string).startsWith("Unknown chat \"42\". Chats: "), "a non-string value refuses naming the registry");
    } finally { rmSync(full, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
