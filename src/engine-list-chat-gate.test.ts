import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { engineListChatBlocker, findEngineTasksForList, listEngineTasks, queueEngineTask } from "./engine.js";
import { installFakeEngine } from "./fake-engine.js";

// The read gate for the engine list --chat filter
// door: the sibling filter doors on this census
// (coding list --chat, background list --chat,
// actions list --chat, and the chats doors
// themselves) resolve a GIVEN value through their
// registry's ONE source before reading, but
// `sam engine list --chat <id>` filtered
// listEngineTasks in the CLI door itself with a raw
// id, so an unknown or folded chat id read as a
// silent empty list with exit 0 - byte-identical to
// a registered chat that genuinely queued no engine
// run. A folded typo (the upper-case form of a real
// id) therefore read as that chat having queued
// nothing, ever, at the door the owner uses to audit
// what engine work one conversation set running
// (live proof 2026-11-30: the live engine store
// holds no tasks at all, and --chat deadbeef-0000,
// the upper-case form of live chat 447baf8d, and
// that exact chat all printed [] with exit 0). The
// door now resolves a GIVEN --chat FIRST through
// engineListChatBlocker / findEngineTasksForList,
// this door's names in engine.ts over
// chatEngineListBlocker in chats.ts (the chat
// registry ONE source the chats doors ride); no
// --chat still lists every task. The writer set is
// graded: every stored task's chatId was validated
// at queue time (queueEngineTask rides
// ChatStore.messages, which throws for an unknown
// chat; the ONE gate's approved engine execution
// queues through that same door, naming its chat by
// construction), and chats are never hard-deleted,
// only archived, with the registry reading
// includeArchived. listEngineTasks keeps its
// permissive contract for internal callers (the
// drain, engineStatus, the history scorecard, and
// the push door's registry read).

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8" }).trim();
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "sam-engine-list-chat-gate-"));
  const sam = join(base, "home");
  const proj = join(base, "proj");
  const binDir = join(base, "bin");
  mkdirSync(sam, { recursive: true });
  mkdirSync(proj, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "proj", scripts: { build: "node -e \"process.exit(0)\"", test: "node -e \"process.exit(0)\"" } }));
  writeFileSync(join(proj, "tracked.txt"), "original\n");
  git(proj, "init", "-q");
  git(proj, "add", "package.json", "tracked.txt");
  git(proj, "commit", "-q", "-m", "initial");
  const fake = installFakeEngine(binDir, { workFile: join(base, "engine-work.mjs"), projectDir: proj });
  setCodeRoot(sam, proj);
  const prev = process.env.SAM_ENGINE_BIN;
  process.env.SAM_ENGINE_BIN = fake;
  return {
    base, sam,
    cleanup() {
      if (prev === undefined) delete process.env.SAM_ENGINE_BIN; else process.env.SAM_ENGINE_BIN = prev;
      rmSync(base, { recursive: true, force: true });
    },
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

test("engine list chat gate: an exact chat reads no blocker, and no chat lists every task", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    const otherId = makeChat(f.sam, "secret other title");
    queueEngineTask(f.sam, { actor: "sam", chatId, spec: "core run spec" });
    queueEngineTask(f.sam, { actor: "sam", chatId: otherId, spec: "other run spec" });
    assert.equal(engineListChatBlocker(f.sam, chatId), null);
    assert.equal(findEngineTasksForList(f.sam).length, 2);
    assert.equal(findEngineTasksForList(f.sam, {}).length, 2);
  } finally { f.cleanup(); }
});

test("engine list chat gate: an unknown chat refuses through the registry's ONE source", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    const blocker = engineListChatBlocker(f.sam, "deadbeef-0000-0000-0000-000000000000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000-0000-0000-000000000000\". Chats: " + chatRegistry(f.sam));
    assert.ok(!(blocker as string).includes("secret plain title"));
    assert.throws(() => findEngineTasksForList(f.sam, { chat: "deadbeef-0000-0000-0000-000000000000" }), new Error(blocker as string));
    assert.equal(engineListChatBlocker(f.sam, chatId), null);
  } finally { f.cleanup(); }
});

test("engine list chat gate: a folded chat id is refused with the one fold correction", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    makeChat(f.sam, "secret other title");
    const folded = engineListChatBlocker(f.sam, chatId.toUpperCase());
    assert.equal(folded, "Unknown chat \"" + chatId.toUpperCase() + "\". Chats: " + chatRegistry(f.sam) + ". Did you mean \"" + chatId + "\"?");
    const unhyphenated = engineListChatBlocker(f.sam, chatId.replace(/-/g, ""));
    assert.equal(unhyphenated, "Unknown chat \"" + chatId.replace(/-/g, "") + "\". Chats: " + chatRegistry(f.sam) + ". Did you mean \"" + chatId + "\"?");
    assert.throws(() => findEngineTasksForList(f.sam, { chat: chatId.toUpperCase() }), new Error(folded as string));
  } finally { f.cleanup(); }
});

test("engine list chat gate: an archived chat reads no blocker and its tasks stay filterable", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    const mine = queueEngineTask(f.sam, { actor: "sam", chatId, spec: "core run spec" });
    const db = new ChatStore(f.sam);
    try { db.archive(chatId, true); } finally { db.close(); }
    // Chats are never hard-deleted, only archived, and
    // the registry reads includeArchived - so a task
    // bound to an archived chat is never phantomed out
    // of the owner's audit by the gate.
    assert.equal(engineListChatBlocker(f.sam, chatId), null);
    const scoped = findEngineTasksForList(f.sam, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
  } finally { f.cleanup(); }
});

test("engine list chat gate: a chat's tasks read back through the resolved door, scoped to that chat alone", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    const otherId = makeChat(f.sam, "secret other title");
    queueEngineTask(f.sam, { actor: "sam", chatId: otherId, spec: "other run spec" });
    const mine = queueEngineTask(f.sam, { actor: "sam", chatId, spec: "core run spec" });
    const scoped = findEngineTasksForList(f.sam, { chat: chatId });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].id, mine.id);
    // A registered chat with no tasks reads a true empty list.
    const emptyId = makeChat(f.sam, "secret empty title");
    assert.deepEqual(findEngineTasksForList(f.sam, { chat: emptyId }), []);
  } finally { f.cleanup(); }
});

test("engine list chat gate: a refused list creates no engine store and reads nothing", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    assert.throws(() => findEngineTasksForList(f.sam, { chat: chatId.toUpperCase() }));
    assert.equal(existsSync(join(f.sam, ".sam", "engine.db")), false);
    assert.equal(existsSync(join(f.sam, ".sam", "engine.json")), false);
  } finally { f.cleanup(); }
});

test("engine list chat gate: listEngineTasks keeps its permissive contract for internal callers", () => {
  const f = fixture();
  try {
    const chatId = makeChat(f.sam, "secret plain title");
    queueEngineTask(f.sam, { actor: "sam", chatId, spec: "core run spec" });
    assert.equal(listEngineTasks(f.sam).filter(t => t.chatId === chatId).length, 1);
    assert.deepEqual(listEngineTasks(f.sam).filter(t => t.chatId === "deadbeef-0000-0000-0000-000000000000"), []);
    assert.deepEqual(listEngineTasks(f.sam).filter(t => t.chatId === chatId.toUpperCase()), []);
  } finally { f.cleanup(); }
});
