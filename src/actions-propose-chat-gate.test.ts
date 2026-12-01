import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatActionsProposeBlocker, findChatForActionsPropose } from "./chats.js";
import { listActions, proposeAction } from "./actions.js";

// The chat gate for the actions propose --chat stamp
// door (refusal-class sweep, 2026-12-01): `sam actions
// propose` gates its profile through
// actionProfileBlocker and its kind through
// actionKindBlocker, but its --chat option passed the
// raw id straight into proposeAction, which stamps
// input.chatId unchecked - so a phantom chat id, or a
// real chat id typed folded (upper-case, or without
// its hyphens), was stamped verbatim onto a pending
// card, exit 0 (scratch proof 2026-12-01: --chat
// nosuchchat and the folded form of a planted chat
// both proposed, both stamped as typed). Every read
// door matches the exact id (chatView, the actions
// list --chat filter, the dashboard card thread), so
// a phantom stamp orphans the card from every chat -
// it waits on the ONE gate with no thread to render
// in - and a folded stamp silently detaches the card
// from the very chat it was proposed for, at the door
// whose sibling list --chat refuses to even read
// under those forms. The CLI door now resolves a
// GIVEN --chat FIRST through chatActionsProposeBlocker
// / findChatForActionsPropose in chats.ts (the chat
// registry ONE source the show, read, send, relay,
// and actions list doors ride) and rides only the
// resolved canonical id into the stamp; no --chat
// still proposes an unstamped card. proposeAction
// keeps its permissive contract for internal callers
// (the chat tool, corrections, notes, the coding /
// engine push doors, and the reproposal seam name
// their chat by construction from a registry record).
// Writer-set grading: every stored chatId on an
// existing card was stamped by one of those
// by-construction callers or by this CLI door itself,
// and chats are never deleted, so gating a GIVEN
// --chat phantoms out no stored card; the unfiltered
// gate list still shows every card.

function fresh(): { root: string; plainId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-actions-propose-chat-gate-"));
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

test("actions propose chat gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, archivedId } = fresh();
  try {
    assert.equal(chatActionsProposeBlocker(root, plainId), null);
    assert.equal(chatActionsProposeBlocker(root, archivedId), null);
    assert.equal(findChatForActionsPropose(root, plainId).id, plainId);
    assert.equal(findChatForActionsPropose(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions propose chat gate: an unknown id names the registry and never a title or a message", () => {
  const { root } = fresh();
  try {
    const refusal = chatActionsProposeBlocker(root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForActionsPropose(root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions propose chat gate: a folded real id refuses with the fold correction", () => {
  const { root, plainId } = fresh();
  try {
    const folded = plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatActionsProposeBlocker(root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?",
    );
    assert.throws(() => findChatForActionsPropose(root, folded), new RegExp("Did you mean \"" + plainId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions propose chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-actions-propose-chat-gate-"));
  try {
    assert.equal(chatActionsProposeBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions propose chat gate: the resolved id is the id the stamp rides", () => {
  const { root, plainId } = fresh();
  try {
    const resolved = findChatForActionsPropose(root, plainId);
    const card = proposeAction(root, { actor: "sam", kind: "note", title: "Stamped card", detail: "d", chatId: resolved.id });
    assert.equal(card.chatId, plainId);
    const listed = listActions(root).filter(a => a.id === card.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, plainId);
    // An unstamped proposal (no --chat) still proposes.
    const unbound = proposeAction(root, { actor: "sam", kind: "note", title: "Unbound card", detail: "d", chatId: null });
    assert.equal(unbound.chatId, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions propose chat gate: proposeAction keeps its permissive contract for internal callers", () => {
  const { root, plainId } = fresh();
  try {
    // Internal callers name their chat by construction;
    // the seam itself does not resolve, by design - the
    // gate lives at the CLI door.
    const card = proposeAction(root, { actor: "sam", kind: "note", title: "Internal card", detail: "d", chatId: plainId });
    assert.equal(card.chatId, plainId);
    assert.equal(listActions(root).filter(a => a.chatId === plainId).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
