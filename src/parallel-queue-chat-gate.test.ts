import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatParallelQueueBlocker, findChatForParallelQueue } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { listParallelJobs, queueParallelJob } from "./parallel-coding.js";

// The chat gate for the parallel queue --chat door
// (refusal-class sweep, 2026-12-01): `sam parallel queue`
// gated its acting profile through parallelProfileBlocker,
// but its --chat option (the chat the queued job reports
// back into) passed the raw id into queueParallelJob, whose
// only chat check is ChatStore.messages near the END of
// the seam - after the actor, spec, code-root, git-tree,
// HEAD, slice, and engine-installed checks - which throws
// the bare "Chat not found", the value not even echoed,
// naming no registry and offering no fold correction
// (scratch proof 2026-12-01: --chat nosuchchat and the
// upper-case hyphenless fold of a planted chat both exited
// 1 on that bare line, while the exact id queued cleanly).
// So a typo and a missing chat read identically at the
// door that queues parallel work to report back into a
// chat, and on an install with no code root or no engine
// the same bad id died even earlier on those refusals.
// The CLI door now resolves --chat FIRST (after the
// profile gate, before queueParallelJob) through
// chatParallelQueueBlocker / findChatForParallelQueue in
// chats.ts (the chat registry ONE source the show, read,
// send, relay, actions list, actions propose, engine
// propose, delegate, corrections check, background
// handoff, coding queue, engine queue, and background
// list doors ride) and rides only the resolved canonical
// id into the queued job. queueParallelJob keeps its bare
// contract for internal callers (the sam_parallel_task
// chat tool names its chat by construction from a
// registry record).
// Writer-set grading: every stored job's chatId was
// validated at queue time or named by construction, and
// chats are never deleted, so gating --chat phantoms out
// no stored record; the unfiltered lists still show every
// record.

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8" }).trim();
}

const ENV = { SAM_ENGINE_BIN: process.execPath } as NodeJS.ProcessEnv;

function fresh(): { base: string; root: string; plainId: string; archivedId: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), "sam-parallel-queue-chat-gate-"));
  const root = join(base, "home");
  const proj = join(base, "proj");
  mkdirSync(root, { recursive: true });
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "tracked.txt"), "original\n");
  git(proj, "init", "-q");
  git(proj, "add", "tracked.txt");
  git(proj, "commit", "-q", "-m", "initial");
  setCodeRoot(root, proj);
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
  return { base, root, plainId, archivedId, cleanup() { rmSync(base, { recursive: true, force: true }); } };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("parallel queue chat gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  try {
    assert.equal(chatParallelQueueBlocker(f.root, f.plainId), null);
    assert.equal(chatParallelQueueBlocker(f.root, f.archivedId), null);
    assert.equal(findChatForParallelQueue(f.root, f.plainId).id, f.plainId);
    assert.equal(findChatForParallelQueue(f.root, f.archivedId).id, f.archivedId);
  } finally { f.cleanup(); }
});

test("parallel queue chat gate: an unknown id names the registry and never a title or a message", () => {
  const f = fresh();
  try {
    const refusal = chatParallelQueueBlocker(f.root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(f.root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForParallelQueue(f.root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { f.cleanup(); }
});

test("parallel queue chat gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  try {
    const folded = f.plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatParallelQueueBlocker(f.root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(f.root) + ". Did you mean \"" + f.plainId + "\"?",
    );
    assert.throws(() => findChatForParallelQueue(f.root, folded), new RegExp("Did you mean \"" + f.plainId + "\""));
  } finally { f.cleanup(); }
});

test("parallel queue chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-parallel-queue-chat-gate-"));
  try {
    assert.equal(chatParallelQueueBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel queue chat gate: the resolved id is the id the queued job rides", () => {
  const f = fresh();
  try {
    const resolved = findChatForParallelQueue(f.root, f.plainId);
    const queued = queueParallelJob(f.root, { actor: "sam", chatId: resolved.id, spec: "do the thing", slices: [{ name: "one", task: "do one thing" }] }, ENV);
    assert.equal(queued.chatId, f.plainId);
    assert.equal(queued.status, "queued");
    const listed = listParallelJobs(f.root).filter(j => j.id === queued.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, f.plainId);
  } finally { f.cleanup(); }
});

test("parallel queue chat gate: queueParallelJob keeps its bare contract for internal callers", () => {
  const f = fresh();
  try {
    assert.throws(
      () => queueParallelJob(f.root, { actor: "sam", chatId: "nosuchchat", spec: "do the thing", slices: [{ name: "one", task: "do one thing" }] }, ENV),
      /Chat not found/,
    );
    assert.equal(listParallelJobs(f.root).length, 0);
  } finally { f.cleanup(); }
});
