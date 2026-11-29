import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { compactionRunBlocker, findChatForCompactionRun, forceCompactChat, getCompaction } from "./compaction.js";

// The compaction gate for the compaction run door:
// `sam compaction run <chat>` rode forceCompactChat
// directly with a raw id, so an unknown id - or a real
// chat id typed folded (upper-case, or without its
// hyphens) - died on the bare "Chat not found", echoing
// not even the value, naming no registry and offering
// no fold correction, at the door the owner uses to
// fold one chat's older turns on demand. Worse, the
// seam's own lookup rode the active-only list, so even
// the EXACT id of an archived chat died the same way
// while the show door read its fold back fine. The CLI
// door now resolves FIRST through compactionRunBlocker
// / findChatForCompactionRun, this door's names over
// the chat registry's ONE source (the chats show gate
// in chats.ts, shared with the compaction show door so
// the doors can never drift): an exact chat id in ANY
// state reads no blocker; anything else refuses with
// the value echoed and the chats named as the registry,
// each described ONLY by id, profile, and state (a
// chat's title, message content, and compaction
// summary never enter a refusal), plus a fold
// correction when exactly one chat id matches folded
// for case and separators. A refused run folds nothing.
// forceCompactChat's lookup now rides store.get so the
// seam agrees with the registry (an archived chat
// folds through the manual door), and it keeps its
// bare "Chat not found" contract for internal callers
// that pass a constructed id - the seam stays
// permissive by design.

function fresh(): { root: string; plainId: string; longId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-compaction-run-gate-"));
  const db = new ChatStore(root);
  let plainId = "";
  let longId = "";
  let archivedId = "";
  try {
    const plain = db.create("secret plain title", "second-shift");
    plainId = plain.id;
    db.add(plain.id, "user", "secret message content");
    const long = db.create("secret long title");
    longId = long.id;
    for (let i = 0; i < 30; i++) db.add(long.id, i % 2 === 0 ? "user" : "assistant", "long turn " + String(i + 1) + " about the plan and its next steps");
    const archived = db.create("secret archived title");
    archivedId = archived.id;
    for (let i = 0; i < 30; i++) db.add(archived.id, i % 2 === 0 ? "user" : "assistant", "archived turn " + String(i + 1) + " about the plan and its next steps");
    db.archive(archived.id, true);
  } finally { db.close(); }
  return { root, plainId, longId, archivedId };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("compaction run gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, longId, archivedId } = fresh();
  try {
    assert.equal(compactionRunBlocker(root, plainId), null);
    assert.equal(findChatForCompactionRun(root, plainId).id, plainId);
    assert.equal(compactionRunBlocker(root, longId), null);
    assert.equal(findChatForCompactionRun(root, longId).id, longId);
    assert.equal(compactionRunBlocker(root, archivedId), null);
    const archived = findChatForCompactionRun(root, archivedId);
    assert.equal(archived.id, archivedId);
    assert.equal(archived.archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction run gate: an unknown id refuses naming the registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = compactionRunBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + fullRegistry(root));
    assert.throws(() => findChatForCompactionRun(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret long title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret message"), "no message content enters a refusal");
    assert.ok(!(blocker as string).includes("long turn"), "no message content enters a refusal");
    assert.ok(!(blocker as string).includes("archived turn"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction run gate: a folded id refuses with the fold correction", () => {
  const { root, longId } = fresh();
  try {
    const upper = longId.toUpperCase();
    const blocker = compactionRunBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + longId + "\"?");
    assert.throws(() => findChatForCompactionRun(root, upper), new Error(blocker as string));
    const bare = longId.replace(/-/g, "");
    const bareBlocker = compactionRunBlocker(root, bare);
    assert.ok((bareBlocker as string).endsWith(". Did you mean \"" + longId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction run gate: a refused run folds nothing", () => {
  const { root, longId } = fresh();
  try {
    assert.notEqual(compactionRunBlocker(root, longId.toUpperCase()), null);
    assert.notEqual(compactionRunBlocker(root, "deadbeef-0000"), null);
    assert.equal(getCompaction(root, longId), null, "no fold was written by the refusals");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction run gate: an exact archived id folds through the resolved door", () => {
  const { root, archivedId } = fresh();
  try {
    // The pre-gate seam died on this exact id with the
    // bare "Chat not found" (its lookup rode the
    // active-only list). Resolved through the gate, the
    // archived chat folds like any registered chat.
    const resolved = findChatForCompactionRun(root, archivedId);
    const result = forceCompactChat(root, resolved.id);
    assert.equal(result.chatId, archivedId);
    assert.equal(result.compactedNow, true);
    const record = getCompaction(root, archivedId);
    assert.ok(record && record.covered === result.covered && record.covered > 0, "the fold is stored on the archived chat");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction run gate: an empty registry refuses naming none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-compaction-run-gate-empty-"));
  try {
    assert.equal(compactionRunBlocker(root, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.throws(() => findChatForCompactionRun(root, "deadbeef-0000"), /Unknown chat "deadbeef-0000"\. Chats: none/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction run gate: forceCompactChat keeps its bare contract for internal callers", () => {
  const { root, longId } = fresh();
  try {
    assert.throws(() => forceCompactChat(root, "deadbeef-0000"), new Error("Chat not found"), "bare on an unknown id");
    assert.throws(() => forceCompactChat(root, longId.toUpperCase()), new Error("Chat not found"), "bare on a folded id");
    assert.equal(getCompaction(root, longId), null, "the bare-contract misses folded nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
