import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatDelegateBlocker, findChatForDelegate } from "./chats.js";
import { listActions, proposeAction } from "./actions.js";
import { listDelegations, proposeDelegation } from "./coding-operatives.js";

// The chat gate for the delegate --chat stamp door
// (refusal-class sweep, 2026-12-01): `sam delegate`
// gates its acting profile through
// delegateProfileBlocker, but its --chat option (the
// chat that receives the branch, diff stat, and test
// result) passed the raw id into BOTH proposeDelegation
// and the proposeAction callback that stamps the
// delegation's card. Unlike the actions and engine
// propose doors, the raw id could not stamp silently
// here: proposeDelegation checks the id itself, deep
// inside the call, AFTER validateDelegateSpec has run
// the repo, branch, prompt, and operative-binary
// checks - but its refusals are the bare seam's own
// words, not the registry's: a non-UUID name and a
// real id typed without its hyphens die on "Invalid
// chat id" (the value not even echoed, no registry
// named, no fold correction), and a UUID-shaped
// phantom or an upper-case fold dies on "Unknown
// chat: <id>" (the registry never named, no fold
// correction), so the owner cannot tell a typo from a
// missing chat and gets no path back to the real id
// (scratch proof 2026-12-01: all four forms exited 1
// on those two bare lines; the exact id proposed and
// stamped canonically). The CLI door now resolves a
// GIVEN --chat FIRST through chatDelegateBlocker /
// findChatForDelegate in chats.ts (the chat registry
// ONE source the show, read, send, relay, actions
// list, actions propose, engine propose, and engine
// list doors ride) and rides only the resolved
// canonical id into both the delegation and its
// card's stamp. proposeDelegation keeps its own bare
// chat check and proposeAction its permissive
// contract for internal callers (the approved
// execution path and the chat tool name their chat by
// construction from a registry record). Writer-set
// grading: every stored chatId on an existing
// delegation or card was stamped by one of those
// by-construction callers or by a CLI propose door
// itself, and chats are never deleted, so gating a
// GIVEN --chat phantoms out no stored record; the
// unfiltered lists still show every record.

function fresh(): { root: string; plainId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-delegate-chat-gate-"));
  const db = new ChatStore(root);
  let plainId = "";
  let archivedId = "";
  try {
    const plain = db.create("secret plain title", "second-shift");
    plainId = plain.id;
    db.add(plain.id, "user", "secret message content");
    const archived = db.create("secret archived title");
    archivedId = archived.id;
    db.add(archived.id, "user", "secret archived ask");
    db.archive(archived.id, true);
  } finally { db.close(); }
  return { root, plainId, archivedId };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

// A delegation can only be proposed where the spec
// validates (real git repo, installed operative
// binary), so the stamp tests ride the
// delegate-profile-gate fixture shape: a temp git repo
// and a fake codex binary named through SAM_CODEX_BIN,
// with a chat planted in the same home.
function delegateFixture(): { base: string; root: string; repoDir: string; chatId: string; cleanup(): void } {
  const base = mkdtempSync(join(tmpdir(), "sam-delegate-chat-gate-card-"));
  const root = join(base, "home");
  const repoDir = join(base, "repo");
  const binDir = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "gate@example.com"]);
  git(repoDir, ["config", "user.name", "Gate Test"]);
  writeFileSync(join(repoDir, "README.md"), "base\n");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "-m", "base"]);
  const fake = join(binDir, "fake-codex");
  writeFileSync(fake, "#!/bin/sh\necho hi\n", { mode: 0o700 });
  chmodSync(fake, 0o700);
  const prev = process.env.SAM_CODEX_BIN;
  process.env.SAM_CODEX_BIN = fake;
  const db = new ChatStore(root);
  let chatId = "";
  try { chatId = db.create("Desk", null).id; } finally { db.close(); }
  return {
    base, root, repoDir, chatId,
    cleanup() {
      if (prev === undefined) delete process.env.SAM_CODEX_BIN; else process.env.SAM_CODEX_BIN = prev;
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test("delegate chat gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, archivedId } = fresh();
  try {
    assert.equal(chatDelegateBlocker(root, plainId), null);
    assert.equal(chatDelegateBlocker(root, archivedId), null);
    assert.equal(findChatForDelegate(root, plainId).id, plainId);
    assert.equal(findChatForDelegate(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate chat gate: an unknown id names the registry and never a title or a message", () => {
  const { root } = fresh();
  try {
    const refusal = chatDelegateBlocker(root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForDelegate(root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate chat gate: a folded real id refuses with the fold correction", () => {
  const { root, plainId } = fresh();
  try {
    const folded = plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatDelegateBlocker(root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?",
    );
    assert.throws(() => findChatForDelegate(root, folded), new RegExp("Did you mean \"" + plainId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-delegate-chat-gate-"));
  try {
    assert.equal(chatDelegateBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("delegate chat gate: the resolved id is the id both the delegation and its card ride", () => {
  const f = delegateFixture();
  try {
    const resolved = findChatForDelegate(f.root, f.chatId);
    const job = proposeDelegation(f.root, { actor: "sam", adapter: "codex", repo: f.repoDir, branch: "sam/test", prompt: "Do the thing", timeoutMs: 120000, chatId: resolved.id }, (detail, title) => proposeAction(f.root, { actor: "sam", kind: "delegate", title, detail, chatId: resolved.id }));
    assert.equal(job.chatId, f.chatId);
    assert.equal(job.status, "pending");
    const listed = listDelegations(f.root).filter(d => d.id === job.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, f.chatId);
    const cards = listActions(f.root).filter(a => a.id === job.actionId);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].chatId, f.chatId);
    assert.equal(cards[0].kind, "delegate");
  } finally { f.cleanup(); }
});

test("delegate chat gate: proposeDelegation keeps its own bare chat check for internal callers", () => {
  const f = delegateFixture();
  try {
    // Internal callers name their chat by construction;
    // the seam's own check stays as it is by design -
    // the registry gate lives at the CLI door.
    assert.throws(
      () => proposeDelegation(f.root, { actor: "sam", adapter: "codex", repo: f.repoDir, branch: "sam/test", prompt: "Do the thing", timeoutMs: 120000, chatId: "11111111-2222-3333-4444-555555555555" }, (detail, title) => proposeAction(f.root, { actor: "sam", kind: "delegate", title, detail })),
      /Unknown chat: 11111111-2222-3333-4444-555555555555/,
    );
    assert.equal(listDelegations(f.root).length, 0);
    assert.equal(listActions(f.root).length, 0);
  } finally { f.cleanup(); }
});
