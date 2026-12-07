import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatEngineQueueBlocker, findChatForEngineQueue } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { listEngineTasks, queueEngineTask } from "./engine.js";
import { installFakeEngine } from "./fake-engine.js";

// The chat gate for the engine queue --chat door
// (refusal-class sweep, 2026-12-01): `sam engine queue`
// gated its acting profile through engineProfileBlocker,
// but its --chat option (the chat the queued run reports
// back into) passed the raw id into queueEngineTask, whose
// only chat check is ChatStore.messages near the END of
// the seam - after the actor, spec, and
// validateEngineDetail's code-root, git-tree, and
// engine-installed checks - which throws the bare
// "Chat not found", the value not even echoed, naming no
// registry and offering no fold correction (scratch proof
// 2026-12-01: --chat nosuchchat and the upper-case
// hyphenless fold of a planted chat both exited 1 on that
// bare line, while the exact id queued cleanly). So a typo
// and a missing chat read identically at the door that
// queues engine work to report back into a chat, and on an
// install with no code root or no engine the same bad id
// died even earlier on those refusals. The CLI door now
// resolves --chat FIRST (after the profile gate, before
// queueEngineTask) through chatEngineQueueBlocker /
// findChatForEngineQueue in chats.ts (the chat registry
// ONE source the show, read, send, relay, actions list,
// actions propose, engine propose, delegate, corrections
// check, background handoff, coding queue, and background
// list doors ride) and rides only the resolved canonical
// id into the queued task. queueEngineTask keeps its bare
// contract for internal callers (the ONE gate's approved
// engine execution queues through that seam naming its
// chat by construction from the proposal record).
// Writer-set grading: every stored task's chatId was
// validated at queue time or named by construction, and
// chats are never deleted, so gating --chat phantoms out
// no stored record; the unfiltered lists still show every
// record.

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8" }).trim();
}

function fresh(): { base: string; root: string; plainId: string; archivedId: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), "sam-engine-queue-chat-gate-"));
  const root = join(base, "home");
  const proj = join(base, "proj");
  const binDir = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(proj, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(proj, "tracked.txt"), "original\n");
  git(proj, "init", "-q");
  git(proj, "add", "tracked.txt");
  git(proj, "commit", "-q", "-m", "initial");
  const fake = installFakeEngine(binDir, { workFile: join(base, "engine-work.mjs"), projectDir: proj });
  setCodeRoot(root, proj);
  const prev = process.env.SAM_ENGINE_BIN;
  process.env.SAM_ENGINE_BIN = fake;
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
  return {
    base, root, plainId, archivedId,
    cleanup() {
      if (prev === undefined) delete process.env.SAM_ENGINE_BIN; else process.env.SAM_ENGINE_BIN = prev;
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("engine queue chat gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  try {
    assert.equal(chatEngineQueueBlocker(f.root, f.plainId), null);
    assert.equal(chatEngineQueueBlocker(f.root, f.archivedId), null);
    assert.equal(findChatForEngineQueue(f.root, f.plainId).id, f.plainId);
    assert.equal(findChatForEngineQueue(f.root, f.archivedId).id, f.archivedId);
  } finally { f.cleanup(); }
});

test("engine queue chat gate: an unknown id names the registry and never a title or a message", () => {
  const f = fresh();
  try {
    const refusal = chatEngineQueueBlocker(f.root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(f.root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForEngineQueue(f.root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { f.cleanup(); }
});

test("engine queue chat gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  try {
    const folded = f.plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatEngineQueueBlocker(f.root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(f.root) + ". Did you mean \"" + f.plainId + "\"?",
    );
    assert.throws(() => findChatForEngineQueue(f.root, folded), new RegExp("Did you mean \"" + f.plainId + "\""));
  } finally { f.cleanup(); }
});

test("engine queue chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-engine-queue-chat-gate-"));
  try {
    assert.equal(chatEngineQueueBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("engine queue chat gate: the resolved id is the id the queued task rides", () => {
  const f = fresh();
  try {
    const resolved = findChatForEngineQueue(f.root, f.plainId);
    const queued = queueEngineTask(f.root, { actor: "sam", chatId: resolved.id, spec: "do the thing" });
    assert.equal(queued.chatId, f.plainId);
    assert.equal(queued.status, "queued");
    const listed = listEngineTasks(f.root).filter(t => t.id === queued.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, f.plainId);
  } finally { f.cleanup(); }
});

test("engine queue chat gate: queueEngineTask keeps its bare contract for internal callers", () => {
  const f = fresh();
  try {
    // Internal callers name their chat by construction;
    // the seam stays as it is by design - the registry
    // gate lives at the CLI door.
    assert.throws(
      () => queueEngineTask(f.root, { actor: "sam", chatId: "nosuchchat", spec: "do the thing" }),
      /Chat not found/,
    );
    assert.equal(listEngineTasks(f.root).length, 0);
  } finally { f.cleanup(); }
});
