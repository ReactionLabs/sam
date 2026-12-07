import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { chatRenameProfileBlocker, renameManagedChat, renameManagedChatForProfile } from "./chat-manage.js";

// The acting-profile gate for the chats rename door
// (refusal-class sweep, 2026-12-01): the single-chat
// manage doors gate the chat id through the chat
// registry, but `sam chats rename <id> <title>
// --profile <name>` passed the acting profile raw into
// renameManagedChat, where requireManaged's belongs-to
// refusal answered "That chat belongs to profile
// 'sam', not 'nosuchprofile'" - a louder failure than
// the silent-empty class, but a misleading one: it
// blames the chat's ownership for an actor that does
// not exist, names no registry, and offers no fold
// correction, so "SAM" and "Second Shift" dead-ended
// on the same line even though the intended profiles
// are unambiguous (live proof 2026-12-01: rename of a
// real sam chat under --profile nosuchprofile, SAM,
// and "Second Shift" all died on that belongs-to line;
// nothing was retitled). The CLI door now resolves its
// acting profile FIRST through
// chatRenameProfileBlocker / renameManagedChatForProfile
// in chat-manage.ts, over chatProfileRefusal - the
// shared registry source the managed, organize, and
// search doors already ride (their refusal texts
// unchanged) - and only a resolved name renames; the
// chat id gate runs after it, unchanged. The writer
// set graded: every stored chat binding was
// registry-validated at creation (CLI chats new rides
// chatProfileBlocker, the dashboard chat door checks
// the agent against the registry, mini spawn and team
// leads name registered profiles, the chat tool names
// its actor by construction), unbound chats resolve to
// coreActor (sam by default, or a dashboard-saved
// defaultAgent validated by dashboardAgentBlocker at
// save time), and profiles are never deleted (no
// agent-removal path exists), so no stored chat is
// phantomed out. renameManagedChat keeps its
// permissive contract for internal callers (the
// sam_manage_chats own tool names its actor by
// construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-chats-rename-profile-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function seed(root: string) {
  const store = new ChatStore(root);
  try {
    const core = store.create("Core planning", null);
    const bound = store.create("Bound thread", "second-shift");
    return { core, bound };
  } finally { store.close(); }
}

function titleOf(root: string, chatId: string): string {
  const db = new ChatStore(root);
  try { return (db.get(chatId) as { title: string }).title; } finally { db.close(); }
}

test("chats rename profile gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatRenameProfileBlocker(root, "sam"), null);
    assert.equal(chatRenameProfileBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename profile gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = chatRenameProfileBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in chats rename acting profile. Valid profiles: sam, second-shift");
    const { core } = seed(root);
    assert.throws(() => renameManagedChatForProfile(root, "nosuchprofile", core.id, "Nope"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename profile gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatRenameProfileBlocker(root, "Second Shift"), "Unknown profile \"Second Shift\" in chats rename acting profile. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.equal(chatRenameProfileBlocker(root, "SAM"), "Unknown profile \"SAM\" in chats rename acting profile. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename profile gate: the profile resolution runs BEFORE the seam - a phantom actor never reaches the belongs-to refusal", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    // Even for a chat id that does not exist at all, the
    // phantom actor is the refusal - not the seam's bare
    // "Chat not found" and not its belongs-to line.
    assert.throws(() => renameManagedChatForProfile(root, "nosuchprofile", "deadbeef-0000", "Nope"), /Unknown profile "nosuchprofile" in chats rename acting profile/);
    assert.throws(() => renameManagedChatForProfile(root, "SAM", core.id, "Nope"), /Did you mean "sam"\?/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename profile gate: a resolved profile renames its own chat through the gated door", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core, bound } = seed(root);
    const renamed = renameManagedChatForProfile(root, "sam", core.id, "A clearer name");
    assert.equal(renamed.id, core.id);
    assert.equal(titleOf(root, core.id), "A clearer name");
    const renamedBound = renameManagedChatForProfile(root, "second-shift", bound.id, "Bound, renamed");
    assert.equal(renamedBound.id, bound.id);
    assert.equal(titleOf(root, bound.id), "Bound, renamed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename profile gate: a resolved profile still meets the seam's belongs-to refusal for another profile's chat", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { bound } = seed(root);
    // Resolution only: the gate names the actor; what
    // rename does with a resolved actor - the belongs-to
    // refusal for a chat bound to another profile - stays
    // the manage seam's own answer, now truthful because
    // both profiles in it exist.
    assert.throws(() => renameManagedChatForProfile(root, "sam", bound.id, "Nope"), /belongs to profile 'second-shift', not 'sam'/);
    assert.equal(titleOf(root, bound.id), "Bound thread", "the seam's refusal retitled nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename profile gate: a refused rename retitles nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    assert.throws(() => renameManagedChatForProfile(root, "nosuchprofile", core.id, "Nope"));
    assert.throws(() => renameManagedChatForProfile(root, "Second Shift", core.id, "Nope"));
    assert.equal(titleOf(root, core.id), "Core planning");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename profile gate: renameManagedChat keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    // The sam_manage_chats own tool rides the seam with
    // an actor from its own turn; the seam's belongs-to
    // shape is unchanged by the door's gate.
    assert.throws(() => renameManagedChat(root, "nosuchprofile", core.id, "Nope"), /That chat belongs to profile 'sam', not 'nosuchprofile'/);
    assert.equal(renameManagedChat(root, "sam", core.id, "Seam rename").title, "Seam rename");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats rename profile gate: the writer set is pinned - every stored chat's profile is registered or the core default", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core, bound } = seed(root);
    for (const chat of [core, bound]) {
      const profile = chat.agent_name ?? "sam";
      assert.equal(chatRenameProfileBlocker(root, profile), null);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
