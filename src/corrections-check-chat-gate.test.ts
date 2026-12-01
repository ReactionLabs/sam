import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatCorrectionsCheckBlocker, findChatForCorrectionsCheck } from "./chats.js";
import { listActions } from "./actions.js";
import { proposeCorrection } from "./corrections.js";

// The chat gate for the corrections check --chat stamp
// door (refusal-class sweep, 2026-12-01): `sam
// corrections check` gates its profile through
// correctionProfileBlocker, but its --chat option (the
// chat the correction came from, stamped on the
// pending law proposal so the card renders in that
// thread) passed the raw id into proposeCorrection,
// which hands it to proposeAction unchecked - so a
// phantom chat id and every folded form of a real one
// were stamped verbatim onto a pending law card, exit
// 0 (scratch proof 2026-12-01: --chat nosuchchat
// proposed a card stamped nosuchchat, and the
// upper-case hyphenless fold of a planted chat
// proposed a second card stamped folded). Every read
// door matches the exact id (chatView, the actions
// list --chat filter, the dashboard card thread), so
// a phantom stamp orphans the card from every chat and
// a folded stamp silently detaches it from the chat
// the correction actually came from. The CLI door now
// resolves a GIVEN --chat FIRST through
// chatCorrectionsCheckBlocker /
// findChatForCorrectionsCheck in chats.ts (the chat
// registry ONE source the show, read, send, relay,
// actions list, actions propose, engine propose,
// delegate, and engine list doors ride) and rides
// only the resolved canonical id into
// proposeCorrection's stamp; no --chat keeps the
// standing unstamped proposal. proposeCorrection
// keeps its permissive contract for internal callers
// (the live turn, consolidation, and the eval battery
// name their chat by construction from a registry
// record). Writer-set grading: every stored chatId on
// an existing law card was stamped by one of those
// by-construction callers or by a CLI propose door
// itself, and chats are never deleted, so gating a
// GIVEN --chat phantoms out no stored record; the
// unfiltered lists still show every record.

function fresh(): { root: string; plainId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-corrections-check-chat-gate-"));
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

test("corrections check chat gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, archivedId } = fresh();
  try {
    assert.equal(chatCorrectionsCheckBlocker(root, plainId), null);
    assert.equal(chatCorrectionsCheckBlocker(root, archivedId), null);
    assert.equal(findChatForCorrectionsCheck(root, plainId).id, plainId);
    assert.equal(findChatForCorrectionsCheck(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("corrections check chat gate: an unknown id names the registry and never a title or a message", () => {
  const { root } = fresh();
  try {
    const refusal = chatCorrectionsCheckBlocker(root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForCorrectionsCheck(root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("corrections check chat gate: a folded real id refuses with the fold correction", () => {
  const { root, plainId } = fresh();
  try {
    const folded = plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatCorrectionsCheckBlocker(root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?",
    );
    assert.throws(() => findChatForCorrectionsCheck(root, folded), new RegExp("Did you mean \"" + plainId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("corrections check chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-corrections-check-chat-gate-"));
  try {
    assert.equal(chatCorrectionsCheckBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("corrections check chat gate: the resolved id is the id the law card rides", () => {
  const { root, plainId } = fresh();
  try {
    const resolved = findChatForCorrectionsCheck(root, plainId);
    const routed = proposeCorrection(root, { actor: "sam", chatId: resolved.id, text: "don't call them leads, call them inquiries" });
    assert.ok(routed);
    assert.equal(routed!.created, true);
    assert.equal(routed!.proposal.chatId, plainId);
    assert.equal(routed!.proposal.kind, "law");
    const listed = listActions(root).filter(a => a.id === routed!.proposal.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, plainId);
    // No --chat keeps the standing unstamped proposal.
    const unstamped = proposeCorrection(root, { actor: "sam", chatId: null, text: "use app instead of software" });
    assert.ok(unstamped);
    assert.equal(unstamped!.proposal.chatId, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("corrections check chat gate: proposeCorrection keeps its permissive contract for internal callers", () => {
  const { root } = fresh();
  try {
    // Internal callers name their chat by construction;
    // the seam stays permissive by design - the
    // registry gate lives at the CLI door.
    const routed = proposeCorrection(root, { actor: "dip", chatId: "chat-1", text: "don't call it a mini" });
    assert.ok(routed);
    assert.equal(routed!.proposal.chatId, "chat-1");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
