import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatCodingQueueBlocker, findChatForCodingQueue } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { listCodingTasks, queueCodingTask } from "./coding.js";

// The chat gate for the coding queue --chat door
// (refusal-class sweep, 2026-12-01): `sam coding queue`
// gated its acting profile through codingProfileBlocker,
// but its --chat option (the chat the queued task reports
// back into) passed the raw id into queueCodingTask, whose
// only chat check is ChatStore.messages near the END of the
// seam - after the actor, spec, code-root, and git-tree
// checks - which throws the bare "Chat not found", the
// value not even echoed, naming no registry and offering
// no fold correction (scratch proof 2026-12-01: --chat
// nosuchchat and the upper-case hyphenless fold of a
// planted chat both exited 1 on that bare line, while the
// exact id queued cleanly). So a typo and a missing chat
// read identically at the door that queues coding work to
// report back into a chat, and on an install with no code
// root the same bad id died even earlier on the code-root
// refusal. The CLI door now resolves --chat FIRST (after
// the profile gate, before queueCodingTask) through
// chatCodingQueueBlocker / findChatForCodingQueue in
// chats.ts (the chat registry ONE source the show, read,
// send, relay, actions list, actions propose, engine
// propose, delegate, corrections check, background
// handoff, and background list doors ride) and rides only
// the resolved canonical id into the queued task.
// queueCodingTask keeps its bare contract for internal
// callers (the sam_coding_task chat tool names its chat by
// construction from a registry record, and the self-work
// bridge queues into a chat it creates in the same act).
// Writer-set grading: every stored task's chatId was
// validated at queue time or named by construction, and
// chats are never deleted, so gating --chat phantoms out
// no stored record; the unfiltered lists still show every
// record.

function fresh(): { base: string; root: string; plainId: string; archivedId: string } {
  const base = mkdtempSync(join(tmpdir(), "sam-coding-queue-chat-gate-"));
  const root = join(base, "home");
  const proj = join(base, "proj");
  mkdirSync(root, { recursive: true });
  mkdirSync(proj, { recursive: true });
  setCodeRoot(root, proj);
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
  return { base, root, plainId, archivedId };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("coding queue chat gate: an exact id reads no blocker and resolves in any state", () => {
  const { base, root, plainId, archivedId } = fresh();
  try {
    assert.equal(chatCodingQueueBlocker(root, plainId), null);
    assert.equal(chatCodingQueueBlocker(root, archivedId), null);
    assert.equal(findChatForCodingQueue(root, plainId).id, plainId);
    assert.equal(findChatForCodingQueue(root, archivedId).id, archivedId);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding queue chat gate: an unknown id names the registry and never a title or a message", () => {
  const { base, root } = fresh();
  try {
    const refusal = chatCodingQueueBlocker(root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForCodingQueue(root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding queue chat gate: a folded real id refuses with the fold correction", () => {
  const { base, root, plainId } = fresh();
  try {
    const folded = plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatCodingQueueBlocker(root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?",
    );
    assert.throws(() => findChatForCodingQueue(root, folded), new RegExp("Did you mean \"" + plainId + "\""));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding queue chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-coding-queue-chat-gate-"));
  try {
    assert.equal(chatCodingQueueBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("coding queue chat gate: the resolved id is the id the queued task rides", () => {
  const { base, root, plainId } = fresh();
  try {
    const resolved = findChatForCodingQueue(root, plainId);
    const queued = queueCodingTask(root, { actor: "sam", chatId: resolved.id, spec: "do the thing" });
    assert.equal(queued.chatId, plainId);
    assert.equal(queued.status, "queued");
    const listed = listCodingTasks(root).filter(t => t.id === queued.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, plainId);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding queue chat gate: queueCodingTask keeps its bare contract for internal callers", () => {
  const { base, root } = fresh();
  try {
    // Internal callers name their chat by construction;
    // the seam stays as it is by design - the registry
    // gate lives at the CLI door.
    assert.throws(
      () => queueCodingTask(root, { actor: "sam", chatId: "nosuchchat", spec: "do the thing" }),
      /Chat not found/,
    );
    assert.equal(listCodingTasks(root).length, 0);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
