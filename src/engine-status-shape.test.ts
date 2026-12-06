import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { ChatStore } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { installFakeEngine } from "./fake-engine.js";
import {
  assertEngineTaskStatus, drainEngineTasks, engineStatus, getEngineTask,
  listEngineTasks, queueEngineTask,
} from "./engine.js";

// Engine task status grading (gap found 2026-12-05,
// hourly run 23:04 EST, proven in that run's research):
// rowToTask cast each stored row's JSON straight to
// EngineTask, so a stored status rode the fold ungraded
// while status IS the queue's classification. Beside
// one clean queued task, a task stored with status
// "QUEUED" (the folded form) read back raw, status
// stored as 42 and as "pending" read back raw the same
// way, and engineStatus counted 1 queued of the 4
// stored tasks. The fold now grades every parsed
// record, and the grade rides the store's validation
// exemption - a shape failure is not a store failure,
// so no engine-store-failed line is ledgered for it.
// The stored value never enters the error: it is the
// owner's record, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-engine-status-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "task-1", actor: "sam", chatId: "chat-1", spec: "do it", title: "Do it",
    provider: null, status: "queued", createdAt: "2026-12-05T00:00:00.000Z",
    startedAt: null, finishedAt: null, result: null, output: null, exitCode: null,
    changes: [], unreviewable: [], verification: null, review: null, git: null,
    ...over,
  };
}

function insertTask(root: string, rec: Record<string, unknown>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "engine.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS engine_tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    db.prepare("INSERT INTO engine_tasks (id, data) VALUES (?, ?)").run(String(rec.id), JSON.stringify(rec));
  } finally { db.close(); }
}

function poisonStatus(root: string, id: string, status: unknown): void {
  const db = openDatabase(join(root, ".sam", "engine.db"));
  try {
    const row = db.prepare("SELECT data FROM engine_tasks WHERE id=?").get(id) as { data: string };
    const task = JSON.parse(row.data) as Record<string, unknown>;
    task.status = status;
    db.prepare("UPDATE engine_tasks SET data=? WHERE id=?").run(JSON.stringify(task), id);
  } finally { db.close(); }
}

function storedStatus(root: string, id: string): unknown {
  const db = openDatabase(join(root, ".sam", "engine.db"));
  try {
    const row = db.prepare("SELECT data FROM engine_tasks WHERE id=?").get(id) as { data: string };
    return (JSON.parse(row.data) as { status: unknown }).status;
  } finally { db.close(); }
}

function storedCount(root: string): number {
  const db = openDatabase(join(root, ".sam", "engine.db"));
  try { return (db.prepare("SELECT COUNT(*) AS n FROM engine_tasks").get() as { n: number }).n; }
  finally { db.close(); }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8" }).trim();
}

/** A full queue-capable fixture (real git code root +
 *  fake engine binary), for the one test that rides
 *  queueEngineTask's own validation. */
function queueFixture() {
  const base = scratch();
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
  const db = new ChatStore(sam);
  let chatId: string;
  try { chatId = db.create("Desk", "trading").id; } finally { db.close(); }
  setCodeRoot(sam, proj);
  const prev = process.env.SAM_ENGINE_BIN;
  process.env.SAM_ENGINE_BIN = fake;
  return {
    base, sam, chatId,
    cleanup() {
      if (prev === undefined) delete process.env.SAM_ENGINE_BIN; else process.env.SAM_ENGINE_BIN = prev;
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test("engine-status-shape: the grade dies named on every status outside the vocabulary, and never carries the stored value", () => {
  for (const bad of ["QUEUED", "Done", "pending", "", " queued", 42, 0, null, undefined, true, { s: "queued" }, ["queued"]]) {
    assert.throws(
      () => assertEngineTaskStatus(record({ status: bad }) as never),
      /Engine task status is not a known engine status/,
    );
  }
  for (const good of ["queued", "running", "done", "blocked", "failed"]) {
    assert.doesNotThrow(() => assertEngineTaskStatus(record({ status: good }) as never));
  }
  assert.throws(
    () => assertEngineTaskStatus(record({ status: "queued-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("queued-secret-value"),
  );
});

test("engine-status-shape: a poisoned status fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    insertTask(root, record({ id: "clean" }));
    insertTask(root, record({ id: "poisoned", status: "QUEUED" }));
    assert.throws(() => listEngineTasks(root), /Engine task status is not a known engine status/);
    assert.throws(() => getEngineTask(root, "poisoned"), /Engine task status is not a known engine status/);
    assert.throws(() => engineStatus(root), /Engine task status is not a known engine status/);
    // The grade rides the store's validation exemption:
    // a shape failure is not a store failure and ledgers
    // no engine-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "engine-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("engine-status-shape: a poisoned status stops the drain named before any task runs", async () => {
  const root = scratch();
  try {
    insertTask(root, record({ id: "clean" }));
    insertTask(root, record({ id: "poisoned", status: 42 }));
    await assert.rejects(
      drainEngineTasks(root),
      /Engine task status is not a known engine status/,
    );
    // Before the grade the drain silently stranded the
    // poisoned task; now nothing runs and both records
    // are left exactly as stored.
    assert.equal(storedStatus(root, "clean"), "queued");
    assert.equal(storedStatus(root, "poisoned"), 42);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "engine-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("engine-status-shape: a poisoned status stops the queue door named and inserts nothing", () => {
  const f = queueFixture();
  try {
    const poisoned = queueEngineTask(f.sam, { actor: "trading", chatId: f.chatId, spec: "poisoned task" });
    poisonStatus(f.sam, poisoned.id, "pending");
    const before = storedCount(f.sam);
    // The queue cap folds the whole registry through
    // listEngineTasks, so the grade fires before the
    // new task is inserted - the cap can no longer
    // understate itself past a misshapen row in silence.
    assert.throws(
      () => queueEngineTask(f.sam, { actor: "trading", chatId: f.chatId, spec: "another task" }),
      /Engine task status is not a known engine status/,
    );
    assert.equal(storedCount(f.sam), before);
    assert.equal(readActivity(f.sam, Number.MAX_SAFE_INTEGER, { kind: "engine-store-failed" }).length, 0);
  } finally { f.cleanup(); }
});

test("engine-status-shape: a clean queue reads back exactly and its status counts are true", () => {
  const root = scratch();
  try {
    insertTask(root, record({ id: "q", status: "queued" }));
    insertTask(root, record({ id: "d", status: "done" }));
    insertTask(root, record({ id: "b", status: "blocked" }));
    const listed = listEngineTasks(root);
    assert.deepEqual(listed.map(t => t.id + ":" + t.status), ["q:queued", "d:done", "b:blocked"]);
    assert.equal(getEngineTask(root, "q")?.status, "queued");
    assert.equal(getEngineTask(root, "no-such-task"), null);
    const status = engineStatus(root);
    assert.equal(status.queued, 1);
    assert.equal(status.done, 1);
    assert.equal(status.blocked, 1);
    assert.equal(status.running, 0);
    assert.equal(status.failed, 0);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "engine-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
