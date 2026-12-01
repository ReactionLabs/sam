import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { chatPinProfileBlocker, pinManagedChat, pinManagedChatForProfile } from "./chat-manage.js";

// The acting-profile gate for the chats pin/unpin
// doors (refusal-class sweep, 2026-12-01): the
// single-chat manage doors gate the chat id through
// the chat registry, and rename resolves its acting
// --profile too, but `sam chats pin <id> --profile
// <name>` and `sam chats unpin <id> --profile <name>`
// passed the acting profile raw into pinManagedChat,
// where requireManaged's belongs-to refusal answered
// "That chat belongs to profile 'sam', not
// 'nosuchprofile'" - the same misleading failure the
// rename door carried: it blames the chat's ownership
// for an actor that does not exist, names no registry,
// and offers no fold correction, so "SAM" and "Second
// Shift" dead-ended on the same line even though the
// intended profiles are unambiguous (live proof
// 2026-12-01: pin and unpin of a real sam chat under
// --profile nosuchprofile, SAM, and "Second Shift" all
// died on that belongs-to line, six probes; no pin
// state changed). Pin and unpin are one seam with a
// boolean, so they share one gate. The CLI doors now
// resolve the acting profile FIRST through
// chatPinProfileBlocker / pinManagedChatForProfile in
// chat-manage.ts, over chatProfileRefusal - the shared
// registry source the managed, organize, search, and
// rename doors already ride (their refusal texts
// unchanged) - and only a resolved name pins or
// unpins; the chat id gate runs after it, unchanged.
// The writer set graded: every stored chat binding was
// registry-validated at creation (CLI chats new rides
// chatProfileBlocker, the dashboard chat door checks
// the agent against the registry, mini spawn and team
// leads name registered profiles, the chat tool names
// its actor by construction), unbound chats resolve to
// coreActor (sam by default, or a dashboard-saved
// defaultAgent validated by dashboardAgentBlocker at
// save time), and profiles are never deleted (no
// agent-removal path exists), so no stored chat is
// phantomed out. pinManagedChat keeps its permissive
// contract for internal callers (the sam_manage_chats
// own tool names its actor by construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-chats-pin-profile-gate-")); }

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

function pinnedOf(root: string, chatId: string): number {
  const db = new ChatStore(root);
  try { return (db.get(chatId) as { pinned?: number }).pinned ?? 0; } finally { db.close(); }
}

test("chats pin profile gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatPinProfileBlocker(root, "sam"), null);
    assert.equal(chatPinProfileBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin profile gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = chatPinProfileBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in chats pin acting profile. Valid profiles: sam, second-shift");
    const { core } = seed(root);
    assert.throws(() => pinManagedChatForProfile(root, "nosuchprofile", core.id, true), new Error(blocker as string));
    assert.throws(() => pinManagedChatForProfile(root, "nosuchprofile", core.id, false), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin profile gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatPinProfileBlocker(root, "Second Shift"), "Unknown profile \"Second Shift\" in chats pin acting profile. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.equal(chatPinProfileBlocker(root, "SAM"), "Unknown profile \"SAM\" in chats pin acting profile. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin profile gate: the profile resolution runs BEFORE the seam - a phantom actor never reaches the belongs-to refusal", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    // Even for a chat id that does not exist at all, the
    // phantom actor is the refusal - not the seam's bare
    // "Chat not found" and not its belongs-to line.
    assert.throws(() => pinManagedChatForProfile(root, "nosuchprofile", "deadbeef-0000", true), /Unknown profile "nosuchprofile" in chats pin acting profile/);
    assert.throws(() => pinManagedChatForProfile(root, "SAM", core.id, false), /Did you mean "sam"\?/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin profile gate: a resolved profile pins and unpins its own chat through the gated door", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core, bound } = seed(root);
    const pinned = pinManagedChatForProfile(root, "sam", core.id, true);
    assert.equal(pinned.id, core.id);
    assert.equal(pinnedOf(root, core.id), 1);
    const unpinned = pinManagedChatForProfile(root, "sam", core.id, false);
    assert.equal(unpinned.id, core.id);
    assert.equal(pinnedOf(root, core.id), 0);
    const pinnedBound = pinManagedChatForProfile(root, "second-shift", bound.id, true);
    assert.equal(pinnedBound.id, bound.id);
    assert.equal(pinnedOf(root, bound.id), 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin profile gate: a resolved profile still meets the seam's belongs-to refusal for another profile's chat", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { bound } = seed(root);
    // Resolution only: the gate names the actor; what
    // pin does with a resolved actor - the belongs-to
    // refusal for a chat bound to another profile - stays
    // the manage seam's own answer, now truthful because
    // both profiles in it exist.
    assert.throws(() => pinManagedChatForProfile(root, "sam", bound.id, true), /belongs to profile 'second-shift', not 'sam'/);
    assert.equal(pinnedOf(root, bound.id), 0, "the seam's refusal pinned nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin profile gate: a refused pin or unpin changes no pin state", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    assert.throws(() => pinManagedChatForProfile(root, "nosuchprofile", core.id, true));
    assert.throws(() => pinManagedChatForProfile(root, "Second Shift", core.id, true));
    assert.equal(pinnedOf(root, core.id), 0);
    pinManagedChatForProfile(root, "sam", core.id, true);
    assert.throws(() => pinManagedChatForProfile(root, "nosuchprofile", core.id, false));
    assert.equal(pinnedOf(root, core.id), 1, "the refused unpin left the pin in place");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin profile gate: pinManagedChat keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    // The sam_manage_chats own tool rides the seam with
    // an actor from its own turn; the seam's belongs-to
    // shape is unchanged by the door's gate.
    assert.throws(() => pinManagedChat(root, "nosuchprofile", core.id, true), /That chat belongs to profile 'sam', not 'nosuchprofile'/);
    assert.equal(pinManagedChat(root, "sam", core.id, true).pinned, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats pin profile gate: the writer set is pinned - every stored chat's profile is registered or the core default", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core, bound } = seed(root);
    for (const chat of [core, bound]) {
      const profile = chat.agent_name ?? "sam";
      assert.equal(chatPinProfileBlocker(root, profile), null);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
