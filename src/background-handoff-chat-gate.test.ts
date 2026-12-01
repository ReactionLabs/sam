import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatBackgroundHandoffBlocker, findChatForBackgroundHandoff } from "./chats.js";
import { listBackgroundTasks, queueBackgroundTask } from "./background.js";

// The chat gate for the background handoff --chat queue
// door (refusal-class sweep, 2026-12-01): `sam
// background handoff` gates its actor through
// backgroundProfileBlocker, but its --chat option (the
// chat the queued task reports back into) passed the
// raw id into queueBackgroundTask, whose only chat
// check is ChatStore.messages inside the seam - which
// throws the bare "Chat not found", the value not even
// echoed, naming no registry and offering no fold
// correction (scratch proof 2026-12-01: --chat
// nosuchchat and the upper-case hyphenless fold of a
// planted chat both exited 1 on that bare line, while
// the exact id queued cleanly). So a typo and a missing
// chat read identically at the door that queues work to
// report back into a chat, with no path back to the
// real id. The CLI door now resolves --chat FIRST
// through chatBackgroundHandoffBlocker /
// findChatForBackgroundHandoff in chats.ts (the chat
// registry ONE source the show, read, send, relay,
// actions list, actions propose, engine propose,
// delegate, corrections check, and background list
// doors ride) and rides only the resolved canonical id
// into the queued task. queueBackgroundTask keeps its
// bare contract for internal callers (the
// sam_handoff_task chat tool names its chat by
// construction from a registry record). Writer-set
// grading: every stored task's chatId was validated at
// queue time or named by construction, and chats are
// never deleted, so gating --chat phantoms out no
// stored record; the unfiltered lists still show every
// record.

function fresh(): { root: string; plainId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-background-handoff-chat-gate-"));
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

test("background handoff chat gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, archivedId } = fresh();
  try {
    assert.equal(chatBackgroundHandoffBlocker(root, plainId), null);
    assert.equal(chatBackgroundHandoffBlocker(root, archivedId), null);
    assert.equal(findChatForBackgroundHandoff(root, plainId).id, plainId);
    assert.equal(findChatForBackgroundHandoff(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background handoff chat gate: an unknown id names the registry and never a title or a message", () => {
  const { root } = fresh();
  try {
    const refusal = chatBackgroundHandoffBlocker(root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForBackgroundHandoff(root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background handoff chat gate: a folded real id refuses with the fold correction", () => {
  const { root, plainId } = fresh();
  try {
    const folded = plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatBackgroundHandoffBlocker(root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?",
    );
    assert.throws(() => findChatForBackgroundHandoff(root, folded), new RegExp("Did you mean \"" + plainId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background handoff chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-background-handoff-chat-gate-"));
  try {
    assert.equal(chatBackgroundHandoffBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background handoff chat gate: the resolved id is the id the queued task rides", () => {
  const { root, plainId } = fresh();
  try {
    const resolved = findChatForBackgroundHandoff(root, plainId);
    const queued = queueBackgroundTask(root, { actor: "sam", chatId: resolved.id, prompt: "do the thing" });
    assert.equal(queued.chatId, plainId);
    assert.equal(queued.status, "queued");
    const listed = listBackgroundTasks(root).filter(t => t.id === queued.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, plainId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("background handoff chat gate: queueBackgroundTask keeps its bare contract for internal callers", () => {
  const { root } = fresh();
  try {
    // Internal callers name their chat by construction;
    // the seam stays as it is by design - the registry
    // gate lives at the CLI door.
    assert.throws(
      () => queueBackgroundTask(root, { actor: "sam", chatId: "nosuchchat", prompt: "do the thing" }),
      /Chat not found/,
    );
    assert.equal(listBackgroundTasks(root).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
