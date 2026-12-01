import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { branchManagedChat, branchManagedChatForProfile, chatBranchProfileBlocker } from "./chat-manage.js";

// The acting-profile gate for the chats branch door
// (refusal-class sweep, 2026-12-01): the single-chat
// manage doors gate the chat id through the chat
// registry, and rename and pin/unpin resolve their
// acting --profile too, but `sam chats branch <id>
// <title> --profile <name>` passed the acting profile
// raw into branchManagedChat, where requireManaged's
// belongs-to refusal answered "That chat belongs to
// profile 'sam', not 'nosuchprofile'" - the same
// misleading failure the rename and pin doors carried:
// it blames the chat's ownership for an actor that does
// not exist, names no registry, and offers no fold
// correction, so "SAM" and "Second Shift" dead-ended
// on the same line even though the intended profiles
// are unambiguous (live proof 2026-12-01: branch of a
// real sam chat under --profile nosuchprofile, SAM,
// and "Second Shift" all died on that belongs-to line,
// three probes; no chat was branched). The CLI door
// now resolves the acting profile FIRST through
// chatBranchProfileBlocker / branchManagedChatForProfile
// in chat-manage.ts, over chatProfileRefusal - the
// shared registry source the managed, organize, search,
// rename, and pin doors already ride (their refusal
// texts unchanged) - and only a resolved name branches;
// the chat id gate runs after it, unchanged. The writer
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
// phantomed out. branchManagedChat keeps its permissive
// contract for internal callers (the sam_manage_chats
// own tool names its actor by construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-chats-branch-profile-gate-")); }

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

function chatCount(root: string): number {
  const db = new ChatStore(root);
  try { return db.list({ includeArchived: true }).length; } finally { db.close(); }
}

test("chats branch profile gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatBranchProfileBlocker(root, "sam"), null);
    assert.equal(chatBranchProfileBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch profile gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = chatBranchProfileBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in chats branch acting profile. Valid profiles: sam, second-shift");
    const { core } = seed(root);
    assert.throws(() => branchManagedChatForProfile(root, "nosuchprofile", core.id, "Branched"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch profile gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatBranchProfileBlocker(root, "Second Shift"), "Unknown profile \"Second Shift\" in chats branch acting profile. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.equal(chatBranchProfileBlocker(root, "SAM"), "Unknown profile \"SAM\" in chats branch acting profile. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch profile gate: the profile resolution runs BEFORE the seam - a phantom actor never reaches the belongs-to refusal", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    // Even for a chat id that does not exist at all, the
    // phantom actor is the refusal - not the seam's bare
    // "Chat not found" and not its belongs-to line.
    assert.throws(() => branchManagedChatForProfile(root, "nosuchprofile", "deadbeef-0000", "Branched"), /Unknown profile "nosuchprofile" in chats branch acting profile/);
    assert.throws(() => branchManagedChatForProfile(root, "SAM", core.id, "Branched"), /Did you mean "sam"\?/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch profile gate: a resolved profile branches its own chat through the gated door", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core, bound } = seed(root);
    const branched = branchManagedChatForProfile(root, "sam", core.id, "Core branch");
    assert.notEqual(branched.id, core.id);
    assert.equal(branched.title, "Core branch");
    assert.equal(branched.parent_chat_id, core.id);
    const branchedBound = branchManagedChatForProfile(root, "second-shift", bound.id, "Bound branch");
    assert.equal(branchedBound.parent_chat_id, bound.id);
    assert.equal(branchedBound.agent_name, "second-shift");
    assert.equal(chatCount(root), 4);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch profile gate: a resolved profile still meets the seam's belongs-to refusal for another profile's chat", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { bound } = seed(root);
    // Resolution only: the gate names the actor; what
    // branch does with a resolved actor - the belongs-to
    // refusal for a chat bound to another profile - stays
    // the manage seam's own answer, now truthful because
    // both profiles in it exist.
    assert.throws(() => branchManagedChatForProfile(root, "sam", bound.id, "Nope"), /belongs to profile 'second-shift', not 'sam'/);
    assert.equal(chatCount(root), 2, "the seam's refusal branched nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch profile gate: a refused branch creates no chat", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    assert.throws(() => branchManagedChatForProfile(root, "nosuchprofile", core.id, "Nope"));
    assert.throws(() => branchManagedChatForProfile(root, "Second Shift", core.id, "Nope"));
    assert.equal(chatCount(root), 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch profile gate: branchManagedChat keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    // The sam_manage_chats own tool rides the seam with
    // an actor from its own turn; the seam's belongs-to
    // shape is unchanged by the door's gate.
    assert.throws(() => branchManagedChat(root, "nosuchprofile", core.id, "Nope"), /That chat belongs to profile 'sam', not 'nosuchprofile'/);
    assert.equal(branchManagedChat(root, "sam", core.id, "Internal branch").title, "Internal branch");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats branch profile gate: the writer set is pinned - every stored chat's profile is registered or the core default", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core, bound } = seed(root);
    for (const chat of [core, bound]) {
      const profile = chat.agent_name ?? "sam";
      assert.equal(chatBranchProfileBlocker(root, profile), null);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
