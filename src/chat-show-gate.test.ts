import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatShowBlocker, findChatForShow } from "./chats.js";

// The chat gate for the chats show door: `sam chats show
// <id>` rode ChatStore.messages directly with a raw id, so
// an unknown id - or a real chat id typed folded
// (upper-case, or without its hyphens) - died on the bare
// "Chat not found", echoing not even the value, naming no
// registry and offering no fold correction, at the door
// the owner uses to read back one conversation's messages.
// The CLI door now resolves through chatShowBlocker /
// findChatForShow (the ONE source over the chat registry
// for this door, following this module's
// chatProfileBlocker shape): an exact id in ANY state
// reads no blocker (show is a pure read, and an archived
// chat stays inspectable); anything else refuses with the
// value echoed and the chats named as the registry, each
// described ONLY by id, profile, and state (a chat's title
// and message content never enter a refusal), plus a fold
// correction when exactly one chat id matches folded for
// case and separators. ChatStore.messages keeps its bare
// contract for internal callers (every turn's context
// assembly rides it) and get keeps its null contract -
// the seam stays as it is by design.

function fresh(): { root: string; activeId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chat-show-gate-"));
  const db = new ChatStore(root);
  let activeId = "";
  let archivedId = "";
  try {
    const active = db.create("secret active title", "second-shift");
    activeId = active.id;
    db.add(active.id, "user", "secret message content");
    const archived = db.create("secret archived title");
    archivedId = archived.id;
    db.archive(archived.id, true);
  } finally { db.close(); }
  return { root, activeId, archivedId };
}

function fullRegistry(root: string): string {
  // The registry order is the store list's own order
  // (pinned DESC, updated_at DESC; chats seeded in the
  // same millisecond tie, so the test reads the order back
  // rather than assuming it) - the per-entry format is
  // what this helper pins.
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("chat show gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, activeId, archivedId } = fresh();
  try {
    assert.equal(chatShowBlocker(root, activeId), null);
    assert.equal(findChatForShow(root, activeId).id, activeId);
    assert.equal(chatShowBlocker(root, archivedId), null);
    const archived = findChatForShow(root, archivedId);
    assert.equal(archived.id, archivedId);
    assert.equal(archived.archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat show gate: an unknown id refuses naming the registry, described by id, profile, and state only", () => {
  const { root, activeId, archivedId } = fresh();
  try {
    const blocker = chatShowBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + fullRegistry(root));
    assert.throws(() => findChatForShow(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret active title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret message"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat show gate: a folded id refuses with the fold correction", () => {
  const { root, activeId, archivedId } = fresh();
  try {
    const folded = activeId.toUpperCase();
    const blocker = chatShowBlocker(root, folded);
    assert.equal(blocker, "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + activeId + "\"?");
    assert.throws(() => findChatForShow(root, folded), new Error(blocker as string));
    const noHyphens = archivedId.replace(/-/g, "");
    assert.ok((chatShowBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + archivedId + "\"?"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat show gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-chat-show-gate-"));
  try {
    assert.equal(chatShowBlocker(root, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.throws(() => findChatForShow(root, "deadbeef-0000"), /Chats: none/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat show gate: a non-string value refuses with the value echoed, and the internal contracts stay", () => {
  const { root, activeId, archivedId } = fresh();
  try {
    assert.equal(
      chatShowBlocker(root, 42),
      "Unknown chat \"42\". Chats: " + fullRegistry(root),
    );
    const db = new ChatStore(root);
    try {
      assert.equal(db.get("deadbeef-0000"), null);
      assert.throws(() => db.messages("deadbeef-0000"), new Error("Chat not found"));
      assert.equal(db.messages(activeId).length, 1);
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
