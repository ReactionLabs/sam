import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatResumeBlocker, findChatForResume } from "./chats.js";

// The chat gate for the chats resume door (refusal-class
// sweep, 2026-11-29): `sam chats resume <id>` rode
// ChatStore.openPartial directly with a raw id, and
// openPartial reads through ChatStore.messages, so an
// unknown id - or a real chat id typed folded (upper-case,
// or without its hyphens) - died on the bare "Chat not
// found", echoing not even the value, naming no registry
// and offering no fold correction, at the door the owner
// uses to continue a killed turn from its saved partial
// reply. The miss was also indistinguishable in shape
// from the door's own state answer: a registered chat
// with no partial reads "No partial reply to resume", so
// a wrong id and a chat with nothing to resume looked
// alike. The CLI door now resolves FIRST through
// chatResumeBlocker / findChatForResume, this door's
// names over the chat registry's ONE source (the shared
// chatRegistryBlocker in chats.ts, the same source the
// show and read doors ride, so the chats doors can never
// drift): an exact id in ANY state reads no blocker
// (resolution only - whether a resolved chat has a
// partial stays openPartial's own answer); anything else
// refuses before anything is read or any turn runs, with
// the value echoed and the chats named as the registry,
// each described ONLY by id, profile, and state (a chat's
// title and message content never enter a refusal), plus
// a fold correction when exactly one chat id matches
// folded for case and separators. openPartial and
// messages keep their contracts for internal callers
// (agent-turn rides openPartial with constructed ids) -
// the seam stays permissive by design.

function fresh(): { root: string; plainId: string; partialId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-resume-gate-"));
  const db = new ChatStore(root);
  let plainId = "";
  let partialId = "";
  let archivedId = "";
  try {
    const plain = db.create("secret plain title", "second-shift");
    plainId = plain.id;
    db.add(plain.id, "user", "secret message content");
    const partial = db.create("secret partial title");
    partialId = partial.id;
    db.add(partial.id, "user", "secret partial ask");
    db.savePartial(partial.id, null, "secret partial reply draft");
    const archived = db.create("secret archived title");
    archivedId = archived.id;
    db.add(archived.id, "user", "secret archived ask");
    db.savePartial(archived.id, null, "secret archived partial");
    db.archive(archived.id, true);
  } finally { db.close(); }
  return { root, plainId, partialId, archivedId };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("chats resume gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, partialId, archivedId } = fresh();
  try {
    assert.equal(chatResumeBlocker(root, plainId), null);
    assert.equal(findChatForResume(root, plainId).id, plainId);
    assert.equal(chatResumeBlocker(root, partialId), null);
    assert.equal(findChatForResume(root, partialId).id, partialId);
    assert.equal(chatResumeBlocker(root, archivedId), null);
    const archived = findChatForResume(root, archivedId);
    assert.equal(archived.id, archivedId);
    assert.equal(archived.archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats resume gate: an unknown id refuses naming the registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatResumeBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + fullRegistry(root));
    assert.throws(() => findChatForResume(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret partial title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret message"), "no message content enters a refusal");
    assert.ok(!(blocker as string).includes("secret partial"), "no partial content enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived"), "no partial content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats resume gate: a folded id refuses with the fold correction", () => {
  const { root, partialId } = fresh();
  try {
    const upper = partialId.toUpperCase();
    const blocker = chatResumeBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + partialId + "\"?");
    assert.throws(() => findChatForResume(root, upper), new Error(blocker as string));
    const bare = partialId.replace(/-/g, "");
    const bareBlocker = chatResumeBlocker(root, bare);
    assert.ok((bareBlocker as string).endsWith(". Did you mean \"" + partialId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats resume gate: a refused resume touches nothing - the partial survives unread and unresumed", () => {
  const { root, partialId } = fresh();
  try {
    assert.notEqual(chatResumeBlocker(root, partialId.toUpperCase()), null);
    assert.notEqual(chatResumeBlocker(root, "deadbeef-0000"), null);
    const db = new ChatStore(root);
    try {
      const open = db.openPartial(partialId);
      assert.ok(open, "the partial is still there after the refusals");
      assert.equal(open?.content, "secret partial reply draft");
      assert.equal(db.messages(partialId).length, 2, "no continuation turn was appended");
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats resume gate: the resolved id rides the seam - a partial reads back, a chat without one reads the door's own answer", () => {
  const { root, plainId, partialId, archivedId } = fresh();
  try {
    const db = new ChatStore(root);
    try {
      const resolvedPartial = findChatForResume(root, partialId);
      const open = db.openPartial(resolvedPartial.id);
      assert.ok(open, "the resolved partial chat's partial reads back");
      assert.equal(open?.partial, 1);
      const resolvedArchived = findChatForResume(root, archivedId);
      assert.ok(db.openPartial(resolvedArchived.id), "an archived chat's partial stays reachable through the resolved door");
      const resolvedPlain = findChatForResume(root, plainId);
      assert.equal(db.openPartial(resolvedPlain.id), null, "a registered chat with no partial resolves and reads null - the door's own 'No partial reply to resume', not a refusal");
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats resume gate: an empty registry and a non-string value refuse plainly", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-chats-resume-gate-empty-"));
  try {
    assert.equal(chatResumeBlocker(root, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    const { root: full } = fresh();
    try {
      assert.ok((chatResumeBlocker(full, 42) as string).startsWith("Unknown chat \"42\". Chats: "), "a non-string value refuses naming the registry");
    } finally { rmSync(full, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
