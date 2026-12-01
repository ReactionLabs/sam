import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { chatSearchProfileBlocker, findManagedChatsForSearch, listManagedChats, searchManagedChats } from "./chat-manage.js";

// The read gate for the chats search door: the sibling
// profile doors on this census (chats managed, chats
// organize, episodes list, artifacts list) resolve a
// GIVEN name through their registry's ONE source before
// reading, but `sam chats search --profile <name>` rode
// searchManagedChats with a raw name, so an unknown
// well-formed profile read as a silent empty hit list
// with exit 0 - byte-identical to a registered profile
// whose chats genuinely contain no match - and a folded
// profile read the same empty bytes, at the door the
// owner uses to ask what was said in one profile's
// conversations. The door now resolves a GIVEN
// --profile FIRST through chatSearchProfileBlocker /
// findManagedChatsForSearch; no --profile still reads
// the standing sam default. searchManagedChats keeps
// its existing contract for internal callers (the
// sam_search_chats and sam_manage_chats own tools name
// their actor by construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-chats-search-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function seed(root: string) {
  const store = new ChatStore(root);
  try {
    const core = store.create("Core planning", null);
    store.add(core.id, "user", "the zebra deployment plan lives here");
    store.add(core.id, "assistant", "noted, zebra plan stored");
    const dip = store.create("Dip thread", "dip");
    store.add(dip.id, "user", "my cortado order and the harbor list");
    const visitor = store.create("Door visitor", "dip", { visitor: true });
    store.add(visitor.id, "user", "visitor words about zebras");
    return { core, dip, visitor };
  } finally { store.close(); }
}

test("chats search gate: sam and a registered profile read no blocker, and no profile reads the sam default", () => {
  const root = fresh();
  try {
    register(root, "dip");
    const { core } = seed(root);
    assert.equal(chatSearchProfileBlocker(root, "sam"), null);
    assert.equal(chatSearchProfileBlocker(root, "dip"), null);
    assert.ok(findManagedChatsForSearch(root, undefined, "zebra").some(h => h.chatId === core.id));
    assert.ok(findManagedChatsForSearch(root, "sam", "zebra").some(h => h.chatId === core.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats search gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = chatSearchProfileBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in chats search filter. Valid profiles: sam, second-shift");
    assert.throws(() => findManagedChatsForSearch(root, "nosuchprofile", "zebra"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats search gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const foldedWords = chatSearchProfileBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in chats search filter. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    const foldedCase = chatSearchProfileBlocker(root, "SAM");
    assert.equal(foldedCase, "Unknown profile \"SAM\" in chats search filter. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
    assert.throws(() => findManagedChatsForSearch(root, "SAM", "zebra"), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats search gate: hits read back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "dip");
    const { core, dip, visitor } = seed(root);
    assert.ok(findManagedChatsForSearch(root, "sam", "zebra").some(h => h.chatId === core.id));
    assert.equal(findManagedChatsForSearch(root, "sam", "zebra").some(h => h.chatId === dip.id), false);
    assert.equal(findManagedChatsForSearch(root, "dip", "zebra").length, 0);
    assert.ok(findManagedChatsForSearch(root, "dip", "cortado").some(h => h.chatId === dip.id));
    // Visitor chats are never in any profile's hits.
    assert.equal(findManagedChatsForSearch(root, "dip", "visitor").some(h => h.chatId === visitor.id), false);
    assert.equal(findManagedChatsForSearch(root, "sam", "visitor").length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats search gate: a registered profile with no matching chats reads a true empty list", () => {
  const root = fresh();
  try {
    register(root, "dip");
    seed(root);
    register(root, "trading");
    assert.deepEqual(findManagedChatsForSearch(root, "trading", "zebra"), []);
    assert.deepEqual(findManagedChatsForSearch(root, "dip", "nonexistentterm"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats search gate: the limit rides the resolved door", () => {
  const root = fresh();
  try {
    const { core } = seed(root);
    const store = new ChatStore(root);
    try {
      for (let i = 0; i < 5; i++) store.add(core.id, "user", "zebra note number " + i);
    } finally { store.close(); }
    assert.equal(findManagedChatsForSearch(root, "sam", "zebra", 2).length, 2);
    assert.ok(findManagedChatsForSearch(root, "sam", "zebra").length > 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats search gate: a refused search reads no message and creates, retitles, and archives nothing", () => {
  const root = fresh();
  try {
    register(root, "dip");
    const { core } = seed(root);
    const before = listManagedChats(root, "sam", { includeArchived: true });
    assert.throws(() => findManagedChatsForSearch(root, "Second Shift", "zebra"));
    assert.deepEqual(listManagedChats(root, "sam", { includeArchived: true }), before);
    assert.equal(listManagedChats(root, "sam", { includeArchived: true })[0].title, core.title);
    // The real profile's hits are untouched by the refused pass.
    assert.ok(findManagedChatsForSearch(root, "sam", "zebra").some(h => h.chatId === core.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats search gate: searchManagedChats keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    register(root, "dip");
    seed(root);
    assert.deepEqual(searchManagedChats(root, "nosuchprofile", "zebra"), []);
    assert.deepEqual(searchManagedChats(root, "Second Shift", "zebra"), []);
    assert.ok(searchManagedChats(root, "dip", "cortado").length > 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats search gate: the writer set is pinned - every stored chat's profile is registered or the core default", () => {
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
      assert.equal(chatSearchProfileBlocker(root, profile), null);
    }
    assert.ok(findManagedChatsForSearch(root, "dip", "cortado").some(h => h.chatId === dip.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
