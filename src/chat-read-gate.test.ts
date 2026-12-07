import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatReadBlocker, findChatForRead } from "./chats.js";
import { chatView } from "./cli-views.js";

// The chat gate for the chats read door: `sam chats read
// <id>` rode chatView, which passed the raw id straight
// into ChatStore.messages, so an unknown id - or a real
// chat id typed folded (upper-case, or without its
// hyphens) - died on the bare "Chat not found", echoing
// not even the value, naming no registry and offering no
// fold correction, at the door the owner uses to read
// back one conversation WITH its action cards. The door
// now resolves through chatReadBlocker / findChatForRead
// (the ONE source over the chat registry for this door,
// sharing the show door's registry logic so the two
// pure-read doors can never drift): an exact id in ANY
// state reads no blocker (read is a pure read, and an
// archived chat stays inspectable); anything else refuses
// with the value echoed and the chats named as the
// registry, each described ONLY by id, profile, and state
// (a chat's title and message content never enter a
// refusal), plus a fold correction when exactly one chat
// id matches folded for case and separators. chatView
// rides the resolved canonical id into both messages and
// the actions filter. ChatStore.messages keeps its bare
// contract for internal callers and get keeps its null
// contract - the seam stays as it is by design.

function fresh(): { root: string; activeId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-chat-read-gate-"));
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
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("chat read gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, activeId, archivedId } = fresh();
  try {
    assert.equal(chatReadBlocker(root, activeId), null);
    assert.equal(findChatForRead(root, activeId).id, activeId);
    assert.equal(chatReadBlocker(root, archivedId), null);
    const archived = findChatForRead(root, archivedId);
    assert.equal(archived.id, archivedId);
    assert.equal(archived.archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat read gate: chatView reads an exact id's messages and refuses a folded or unknown id through the gate", () => {
  const { root, activeId } = fresh();
  try {
    const view = chatView(root, activeId);
    assert.equal((view.messages as unknown[]).length, 1);
    assert.deepEqual(view.actions, []);
    const folded = activeId.toUpperCase();
    assert.throws(() => chatView(root, folded), new Error(chatReadBlocker(root, folded) as string));
    assert.throws(() => chatView(root, "deadbeef-0000"), /Unknown chat "deadbeef-0000"\. Chats: /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat read gate: an unknown id refuses naming the registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = chatReadBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + fullRegistry(root));
    assert.throws(() => findChatForRead(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret active title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret message"), "no message content enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat read gate: a folded id refuses with the fold correction", () => {
  const { root, activeId, archivedId } = fresh();
  try {
    const folded = activeId.toUpperCase();
    const blocker = chatReadBlocker(root, folded);
    assert.equal(blocker, "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + activeId + "\"?");
    assert.throws(() => findChatForRead(root, folded), new Error(blocker as string));
    const noHyphens = archivedId.replace(/-/g, "");
    assert.ok((chatReadBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + archivedId + "\"?"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chat read gate: an empty registry reads none, a non-string refuses echoed, and the internal contracts stay", () => {
  const empty = mkdtempSync(join(tmpdir(), "sam-chat-read-gate-"));
  const { root, activeId } = fresh();
  try {
    assert.equal(chatReadBlocker(empty, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.throws(() => findChatForRead(empty, "deadbeef-0000"), /Chats: none/);
    assert.equal(
      chatReadBlocker(root, 42),
      "Unknown chat \"42\". Chats: " + fullRegistry(root),
    );
    const db = new ChatStore(root);
    try {
      assert.equal(db.get("deadbeef-0000"), null);
      assert.throws(() => db.messages("deadbeef-0000"), new Error("Chat not found"));
      assert.equal(db.messages(activeId).length, 1);
    } finally { db.close(); }
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
