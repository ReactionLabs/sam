import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { listManagedChats } from "./chat-manage.js";
import { chatOrganizeProfileBlocker, organizeChats, organizeChatsForProfile } from "./chat-organize.js";
import { readActivity } from "./activity.js";

// The act gate for the chats organize door: the sibling
// profile doors on this census (chats managed, episodes
// list, artifacts list) resolve a GIVEN name through their
// registry's ONE source before reading, but
// `sam chats organize --profile <name>` rode organizeChats
// with a raw name, so an unknown well-formed profile ran a
// "nothing to do" pass over scanned 0 with exit 0 -
// byte-identical to a registered profile whose chats are
// all tidy - and, the pass being an act, it also wrote its
// chat-organize ledger line under the phantom or folded
// actor, minting a history for a profile that does not
// exist. The door now resolves its acting profile FIRST
// through chatOrganizeProfileBlocker /
// organizeChatsForProfile (the shared chatProfileRefusal
// in chat-manage.ts with this door's name); a refused pass
// organizes nothing and ledgers nothing. organizeChats
// keeps its existing contract for internal callers (the
// sam_manage_chats own tool names its actor by
// construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-chats-organize-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function seed(root: string) {
  const store = new ChatStore(root);
  try {
    const core = store.create("Core planning", null);
    store.add(core.id, "user", "hello");
    store.add(core.id, "assistant", "hi, planning underway");
    const dipSmoke = store.create("Smoke check", "dip");
    store.add(dipSmoke.id, "user", "ping");
    return { core, dipSmoke };
  } finally { store.close(); }
}

const later = new Date(Date.now() + 30 * 86_400_000);
const completer = async () => "A Real Title";

function organizeLines(root: string) {
  return readActivity(root, 500).filter(l => l.kind === "chat-organize");
}

test("chats organize gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    register(root, "dip");
    seed(root);
    assert.equal(chatOrganizeProfileBlocker(root, "sam"), null);
    assert.equal(chatOrganizeProfileBlocker(root, "dip"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats organize gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = chatOrganizeProfileBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in chats organize. Valid profiles: sam, second-shift");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats organize gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatOrganizeProfileBlocker(root, "Second Shift"), "Unknown profile \"Second Shift\" in chats organize. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.equal(chatOrganizeProfileBlocker(root, "SAM"), "Unknown profile \"SAM\" in chats organize. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats organize gate: a refused pass organizes nothing and ledgers nothing", async () => {
  const root = fresh();
  try {
    register(root, "dip");
    const { core, dipSmoke } = seed(root);
    await assert.rejects(() => organizeChatsForProfile(root, "nosuchprofile", { now: later, complete: completer }), /Unknown profile "nosuchprofile" in chats organize/);
    await assert.rejects(() => organizeChatsForProfile(root, "SAM", { now: later, complete: completer }), /Did you mean "sam"\?/);
    assert.deepEqual(organizeLines(root), []);
    // The stale smoke chat that a sam pass would have left
    // alone and a dip pass would archive is untouched, and
    // no chat was renamed or archived under any profile.
    assert.deepEqual(listManagedChats(root, "dip", { includeArchived: true }).map(c => c.id), [dipSmoke.id]);
    const store = new ChatStore(root);
    try {
      assert.equal(store.get(dipSmoke.id)?.archived ?? 0, 0);
      assert.equal(store.get(core.id)?.title, "Core planning");
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats organize gate: an exact profile's pass runs scoped to that profile and ledgers under it", async () => {
  const root = fresh();
  try {
    register(root, "dip");
    const { core, dipSmoke } = seed(root);
    const result = await organizeChatsForProfile(root, "dip", { now: later, complete: completer });
    assert.equal(result.scanned, 1);
    assert.deepEqual(result.archived.map(a => a.chatId), [dipSmoke.id]);
    const lines = organizeLines(root);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].actor, "dip");
    // The core chat was never in the dip pass's scope.
    const store = new ChatStore(root);
    try { assert.equal(store.get(core.id)?.archived ?? 0, 0); } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats organize gate: the sam default pass still runs through the gated door", async () => {
  const root = fresh();
  try {
    seed(root);
    const result = await organizeChatsForProfile(root, "sam", { now: later, complete: completer });
    assert.equal(result.scanned, 1);
    assert.deepEqual(result.archived, []);
    assert.equal(organizeLines(root).length, 1);
    assert.equal(organizeLines(root)[0].actor, "sam");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats organize gate: organizeChats keeps its permissive contract for internal callers", async () => {
  const root = fresh();
  try {
    register(root, "dip");
    seed(root);
    const result = await organizeChats(root, "nosuchprofile", { now: later, complete: completer });
    assert.equal(result.scanned, 0);
    assert.deepEqual(result.renamed, []);
    assert.deepEqual(result.archived, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats organize gate: the writer set is pinned - every stored chat's profile is registered or the core default", async () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const { core, dipSmoke } = seed(root);
    for (const chat of [core, dipSmoke]) {
      const profile = chat.agent_name ?? "sam";
      assert.equal(chatOrganizeProfileBlocker(root, profile), null);
    }
    const result = await organizeChatsForProfile(root, "dip", { now: later, complete: completer });
    assert.equal(result.scanned, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
