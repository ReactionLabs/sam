import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { chatManagedProfileBlocker, findManagedChatsForList, listManagedChats } from "./chat-manage.js";

// The read gate for the chats managed door: the sibling
// profile doors on this census (episodes list, artifacts
// list, deliveries list) resolve a GIVEN name through
// their registry's ONE source before reading, but
// `sam chats managed --profile <name>` rode
// listManagedChats with a raw name, so an unknown
// well-formed profile read as a silent empty list with
// exit 0 - byte-identical to a registered profile that
// genuinely manages no chats - and a folded profile read
// the same empty bytes, at the door the owner uses to
// see one profile's conversation space. The door now
// resolves a GIVEN --profile FIRST through
// chatManagedProfileBlocker / findManagedChatsForList;
// no --profile still reads the standing sam default.
// listManagedChats keeps its existing contract for
// internal callers (the sam_manage_chats own tool names
// its actor by construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-chats-managed-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function seed(root: string) {
  const store = new ChatStore(root);
  try {
    const core = store.create("Core planning", null);
    const dip = store.create("Dip thread", "dip");
    const visitor = store.create("Door visitor", "dip", { visitor: true });
    return { core, dip, visitor };
  } finally { store.close(); }
}

test("chats managed gate: sam and a registered profile read no blocker, and no profile reads the sam default", () => {
  const root = fresh();
  try {
    register(root, "dip");
    const { core } = seed(root);
    assert.equal(chatManagedProfileBlocker(root, "sam"), null);
    assert.equal(chatManagedProfileBlocker(root, "dip"), null);
    assert.deepEqual(findManagedChatsForList(root).map(c => c.id), [core.id]);
    assert.deepEqual(findManagedChatsForList(root, "sam").map(c => c.id), [core.id]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats managed gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = chatManagedProfileBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in chats managed filter. Valid profiles: sam, second-shift");
    assert.throws(() => findManagedChatsForList(root, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats managed gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const foldedWords = chatManagedProfileBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in chats managed filter. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    const foldedCase = chatManagedProfileBlocker(root, "SAM");
    assert.equal(foldedCase, "Unknown profile \"SAM\" in chats managed filter. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
    assert.throws(() => findManagedChatsForList(root, "SAM"), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats managed gate: a profile's chats read back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "dip");
    const { core, dip, visitor } = seed(root);
    assert.deepEqual(findManagedChatsForList(root, "dip").map(c => c.id), [dip.id]);
    assert.equal(findManagedChatsForList(root, "dip").some(c => c.id === visitor.id), false);
    assert.deepEqual(findManagedChatsForList(root, "sam").map(c => c.id), [core.id]);
    // A registered profile with no chats reads a true empty list.
    register(root, "trading");
    assert.deepEqual(findManagedChatsForList(root, "trading"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats managed gate: the archived flag rides the resolved door", () => {
  const root = fresh();
  try {
    const { core } = seed(root);
    const store = new ChatStore(root);
    try { store.archive(core.id, true); } finally { store.close(); }
    assert.deepEqual(findManagedChatsForList(root, "sam"), []);
    assert.deepEqual(findManagedChatsForList(root, "sam", { includeArchived: true }).map(c => c.id), [core.id]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats managed gate: a refused list creates, retitles, and archives nothing", () => {
  const root = fresh();
  try {
    register(root, "dip");
    const { core } = seed(root);
    const before = listManagedChats(root, "sam", { includeArchived: true });
    assert.throws(() => findManagedChatsForList(root, "Second Shift"));
    assert.deepEqual(listManagedChats(root, "sam", { includeArchived: true }), before);
    assert.equal(listManagedChats(root, "sam", { includeArchived: true })[0].title, core.title);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats managed gate: listManagedChats keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    register(root, "dip");
    seed(root);
    assert.deepEqual(listManagedChats(root, "nosuchprofile"), []);
    assert.deepEqual(listManagedChats(root, "Second Shift"), []);
    assert.equal(listManagedChats(root, "dip").length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats managed gate: the writer set is pinned - every stored chat's profile is registered or the core default", () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const { core, dip } = seed(root);
    // Bound chats name registered profiles; the unbound
    // chat resolves to the core actor ("sam" here, no
    // dashboard config saved), itself a registry name.
    for (const chat of [core, dip]) {
      const profile = chat.agent_name ?? "sam";
      assert.equal(chatManagedProfileBlocker(root, profile), null);
    }
    assert.deepEqual(findManagedChatsForList(root, "dip").map(c => c.id), [dip.id]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
