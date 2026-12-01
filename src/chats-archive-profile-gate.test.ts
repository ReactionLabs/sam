import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { archiveManagedChat, archiveManagedChatForProfile, chatArchiveProfileBlocker, unarchiveManagedChat } from "./chat-manage.js";

// The acting-profile gate for the chats archive /
// unarchive doors (refusal-class sweep, 2026-12-01):
// the single-chat manage doors gate the chat id
// through the chat registry, and rename, pin/unpin,
// and branch resolve their acting --profile too, but
// `sam chats archive <id> --profile <name>` and
// `sam chats unarchive <id> --profile <name>` passed
// the acting profile raw into archiveManagedChat /
// unarchiveManagedChat, where requireManaged's
// belongs-to refusal answered "That chat belongs to
// profile 'sam', not 'nosuchprofile'" - the same
// misleading failure the rename, pin, and branch
// doors carried: it blames the chat's ownership for
// an actor that does not exist, names no registry,
// and offers no fold correction, so "SAM" and
// "Second Shift" dead-ended on the same line even
// though the intended profiles are unambiguous (live
// proof 2026-12-01: archive and unarchive of a real
// sam chat under --profile nosuchprofile, SAM, and
// "Second Shift" all died on that belongs-to line,
// six probes; no archive state changed). Archive and
// unarchive are one seam with a boolean, so they
// share one gate. The CLI doors now resolve the
// acting profile FIRST through
// chatArchiveProfileBlocker /
// archiveManagedChatForProfile in chat-manage.ts,
// over chatProfileRefusal - the shared registry
// source the managed, organize, search, rename, pin,
// and branch doors already ride (their refusal texts
// unchanged) - and only a resolved name archives or
// unarchives; the chat id gate runs after it,
// unchanged. The writer set graded: every stored
// chat binding was registry-validated at creation
// (CLI chats new rides chatProfileBlocker, the
// dashboard chat door checks the agent against the
// registry, mini spawn and team leads name registered
// profiles, the chat tool names its actor by
// construction), unbound chats resolve to coreActor
// (sam by default, or a dashboard-saved defaultAgent
// validated by dashboardAgentBlocker at save time),
// and profiles are never deleted (no agent-removal
// path exists), so no stored chat is phantomed out.
// archiveManagedChat and unarchiveManagedChat keep
// their permissive contract for internal callers
// (the sam_manage_chats own tool names its actor by
// construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-chats-archive-profile-gate-")); }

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

function archivedState(root: string, id: string): number {
  const db = new ChatStore(root);
  try { return db.get(id)?.archived ?? -1; } finally { db.close(); }
}

test("chats archive profile gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatArchiveProfileBlocker(root, "sam"), null);
    assert.equal(chatArchiveProfileBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive profile gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = chatArchiveProfileBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in chats archive acting profile. Valid profiles: sam, second-shift");
    const { core } = seed(root);
    assert.throws(() => archiveManagedChatForProfile(root, "nosuchprofile", core.id, true), new Error(blocker as string));
    assert.throws(() => archiveManagedChatForProfile(root, "nosuchprofile", core.id, false), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive profile gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(chatArchiveProfileBlocker(root, "Second Shift"), "Unknown profile \"Second Shift\" in chats archive acting profile. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.equal(chatArchiveProfileBlocker(root, "SAM"), "Unknown profile \"SAM\" in chats archive acting profile. Valid profiles: sam, second-shift. Did you mean \"sam\"?");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive profile gate: the profile resolution runs BEFORE the seam - a phantom actor never reaches the belongs-to refusal", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    // Even for a chat id that does not exist at all, the
    // phantom actor is the refusal - not the seam's bare
    // "Chat not found" and not its belongs-to line.
    assert.throws(() => archiveManagedChatForProfile(root, "nosuchprofile", "deadbeef-0000", true), /Unknown profile "nosuchprofile" in chats archive acting profile/);
    assert.throws(() => archiveManagedChatForProfile(root, "SAM", core.id, false), /Did you mean "sam"\?/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive profile gate: a resolved profile archives and unarchives its own chat through the gated door", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core, bound } = seed(root);
    assert.equal(archiveManagedChatForProfile(root, "sam", core.id, true).archived, 1);
    assert.equal(archivedState(root, core.id), 1);
    assert.equal(archiveManagedChatForProfile(root, "sam", core.id, false).archived, 0);
    assert.equal(archivedState(root, core.id), 0);
    assert.equal(archiveManagedChatForProfile(root, "second-shift", bound.id, true).archived, 1);
    assert.equal(archivedState(root, bound.id), 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive profile gate: a resolved profile still meets the seam's belongs-to refusal for another profile's chat", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { bound } = seed(root);
    // Resolution only: the gate names the actor; what
    // archive does with a resolved actor - the belongs-to
    // refusal for a chat bound to another profile - stays
    // the manage seam's own answer, now truthful because
    // both profiles in it exist.
    assert.throws(() => archiveManagedChatForProfile(root, "sam", bound.id, true), /belongs to profile 'second-shift', not 'sam'/);
    assert.equal(archivedState(root, bound.id), 0, "the seam's refusal archived nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive profile gate: a refused archive or unarchive changes no archive state", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    assert.throws(() => archiveManagedChatForProfile(root, "nosuchprofile", core.id, true));
    assert.throws(() => archiveManagedChatForProfile(root, "Second Shift", core.id, true));
    assert.equal(archivedState(root, core.id), 0);
    archiveManagedChatForProfile(root, "sam", core.id, true);
    assert.throws(() => archiveManagedChatForProfile(root, "nosuchprofile", core.id, false));
    assert.equal(archivedState(root, core.id), 1, "a refused unarchive leaves the chat archived");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive profile gate: archiveManagedChat and unarchiveManagedChat keep their permissive contract for internal callers", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core } = seed(root);
    // The sam_manage_chats own tool rides the seam with
    // an actor from its own turn; the seam's belongs-to
    // shape is unchanged by the door's gate.
    assert.throws(() => archiveManagedChat(root, "nosuchprofile", core.id), /That chat belongs to profile 'sam', not 'nosuchprofile'/);
    assert.equal(archiveManagedChat(root, "sam", core.id).archived, 1);
    assert.equal(unarchiveManagedChat(root, "sam", core.id).archived, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("chats archive profile gate: the writer set is pinned - every stored chat's profile is registered or the core default", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const { core, bound } = seed(root);
    for (const chat of [core, bound]) {
      const profile = chat.agent_name ?? "sam";
      assert.equal(chatArchiveProfileBlocker(root, profile), null);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
