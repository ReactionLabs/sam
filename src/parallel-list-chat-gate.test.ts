import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { findParallelJobsForList, listParallelJobs, parallelListChatBlocker, queueParallelJob } from "./parallel-coding.js";

// The read gate for the parallel list --chat filter
// door: the sibling filter doors on this census
// (engine list --chat, coding list --chat,
// background list --chat, actions list --chat, and
// the chats doors themselves) resolve a GIVEN value
// through their registry's ONE source before
// reading, but `sam parallel list --chat <id>`
// filtered listParallelJobs in the CLI door itself
// with a raw id, so an unknown or folded chat id
// read as a silent empty list with exit 0 -
// byte-identical to a registered chat that
// genuinely queued no parallel job. A folded typo
// (the upper-case form of a real id) therefore read
// as that chat having queued nothing, ever, at the
// door the owner uses to audit what parallel work
// one conversation set running (live proof
// 2026-11-30: the live parallel store holds no jobs
// at all, and --chat deadbeef-0000, the upper-case
// form of live chat 447baf8d, and that exact chat
// all printed [] with exit 0). The door now
// resolves a GIVEN --chat FIRST through
// parallelListChatBlocker / findParallelJobsForList,
// this door's names in parallel-coding.ts over
// chatParallelListBlocker in chats.ts (the chat
// registry ONE source the chats doors ride); no
// --chat still lists every job. The writer set is
// graded: every stored job's chatId was validated
// at queue time (queueParallelJob rides
// ChatStore.messages, which throws for an unknown
// chat; the sam_parallel_task chat tool names its
// chat by construction), and chats are never
// hard-deleted, only archived, with the registry
// reading includeArchived. listParallelJobs keeps
// its permissive contract for internal callers
// (the drain, parallelSummary, the show/push
// doors' registry reads, and the queue's own
// capacity count).

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8" }).trim();
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "sam-parallel-list-chat-gate-"));
  const sam = join(base, "home");
  const proj = join(base, "proj");
  mkdirSync(sam, { recursive: true });
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "proj", scripts: { build: "node -e \"process.exit(0)\"", test: "node -e \"process.exit(0)\"" } }));
  writeFileSync(join(proj, "tracked.txt"), "original\n");
  git(proj, "init", "-q");
  git(proj, "add", "package.json", "tracked.txt");
  git(proj, "commit", "-q", "-m", "initial");
  setCodeRoot(sam, proj);
  return {
    base, sam,
    env: { SAM_ENGINE_BIN: process.execPath } as NodeJS.ProcessEnv,
    cleanup() { rmSync(base, { recursive: true, force: true }); },
  };
}

function chatRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function makeChat(root: string, title: string): string {
  const db = new ChatStore(root);
  try { return db.create(title).id; } finally { db.close(); }
}

function queue(root: string, chatId: string, spec: string, env: NodeJS.ProcessEnv) {
  return queueParallelJob(root, { actor: "sam", chatId, spec, slices: [{ name: "only", task: "do the one thing" }] }, env);
}

test("parallel list chat gate: an exact chat reads no blocker, and no chat lists every job", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    const otherId = makeChat(f.sam, "secret other title");
    queue(f.sam, chatId, "core job spec", f.env);
    queue(f.sam, otherId, "other job spec", f.env);
    assert.equal(parallelListChatBlocker(f.sam, chatId), null);
    assert.equal(findParallelJobsForList(f.sam).length, 2);
    assert.equal(findParallelJobsForList(f.sam, {}).length, 2);
  } finally { f.cleanup(); }
});

test("parallel list chat gate: an unknown chat refuses through the registry's ONE source", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    const blocker = parallelListChatBlocker(f.sam, "deadbeef-0000-0000-0000-000000000000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000-0000-0000-000000000000\". Chats: " + chatRegistry(f.sam));
    assert.ok(!(blocker as string).includes("secret plain title"));
    assert.throws(() => findParallelJobsForList(f.sam, { chat: "deadbeef-0000-0000-0000-000000000000" }), new Error(blocker as string));
    assert.equal(parallelListChatBlocker(f.sam, chatId), null);
  } finally { f.cleanup(); }
});

test("parallel list chat gate: a folded chat id is refused with the one fold correction", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    makeChat(f.sam, "secret other title");
    const folded = parallelListChatBlocker(f.sam, chatId.toUpperCase());
    assert.equal(folded, "Unknown chat \"" + chatId.toUpperCase() + "\". Chats: " + chatRegistry(f.sam) + ". Did you mean \"" + chatId + "\"?");
    const unhyphenated = parallelListChatBlocker(f.sam, chatId.replace(/-/g, ""));
    assert.equal(unhyphenated, "Unknown chat \"" + chatId.replace(/-/g, "") + "\". Chats: " + chatRegistry(f.sam) + ". Did you mean \"" + chatId + "\"?");
    assert.throws(() => findParallelJobsForList(f.sam, { chat: chatId.toUpperCase() }), new Error(folded as string));
  } finally { f.cleanup(); }
});

test("parallel list chat gate: an archived chat reads no blocker and its jobs stay filterable", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    const mine = queue(f.sam, chatId, "core job spec", f.env);
    const db = new ChatStore(f.sam);
    try { db.archive(chatId, true); } finally { db.close(); }
    // Chats are never hard-deleted, only archived, and
    // the registry reads includeArchived - so a job
    // bound to an archived chat is never phantomed out
    // of the owner's audit by the gate.
    assert.equal(parallelListChatBlocker(f.sam, chatId), null);
    const scoped = findParallelJobsForList(f.sam, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
  } finally { f.cleanup(); }
});

test("parallel list chat gate: a chat's jobs read back through the resolved door, scoped to that chat alone", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    const otherId = makeChat(f.sam, "secret other title");
    queue(f.sam, otherId, "other job spec", f.env);
    const mine = queue(f.sam, chatId, "core job spec", f.env);
    const scoped = findParallelJobsForList(f.sam, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
    // A registered chat with no jobs reads a true empty list.
    const emptyId = makeChat(f.sam, "secret empty title");
    assert.deepEqual(findParallelJobsForList(f.sam, { chat: emptyId }), []);
  } finally { f.cleanup(); }
});

test("parallel list chat gate: a refused list creates no parallel store and reads nothing", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    assert.throws(() => findParallelJobsForList(f.sam, { chat: chatId.toUpperCase() }));
    assert.equal(existsSync(join(f.sam, ".sam", "parallel.db")), false);
  } finally { f.cleanup(); }
});

test("parallel list chat gate: listParallelJobs keeps its permissive contract for internal callers", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    queue(f.sam, chatId, "core job spec", f.env);
    assert.equal(listParallelJobs(f.sam).filter(j => j.chatId === chatId).length, 1);
    assert.deepEqual(listParallelJobs(f.sam).filter(j => j.chatId === "deadbeef-0000-0000-0000-000000000000"), []);
    assert.deepEqual(listParallelJobs(f.sam).filter(j => j.chatId === chatId.toUpperCase()), []);
  } finally { f.cleanup(); }
});
