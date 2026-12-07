import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { enginePushBlocker, findEngineTaskForPush, getEngineTask, listEngineTasks, queueEngineTask, updateEngineTask } from "./engine.js";
import { installFakeEngine } from "./fake-engine.js";

// The engine gate for the engine push door:
// `sam engine push <task-id>` rode
// listEngineTasks().find with a raw id in the CLI door
// itself, so an unknown id - or a real task id typed
// folded (upper-case, or without its hyphens) - died on
// the bare "Unknown engine task: <id>", naming no
// registry and offering no fold correction, at the door
// the owner uses to propose pushing a finished engine
// run's sam/<task> branch (the proposal rides the ONE
// gate). The CLI door now resolves through
// enginePushBlocker / findEngineTaskForPush (the ONE
// source over the engine task registry for this door,
// the blocker taking the registry list in the
// approvalInspectBlocker shape): an exact id in ANY
// state reads no blocker (resolution is not a state
// judgment - the door's own branch and pending-changes
// checks stay the ONE source for whether a resolved task
// can be proposed); anything else refuses with the value
// echoed and the engine tasks named as the registry,
// each described ONLY by id, actor, and status (a task's
// title, spec, and result never enter a refusal), plus a
// fold correction when exactly one task id matches
// folded for case and separators. listEngineTasks /
// getEngineTask keep their contracts for internal
// callers - the seam stays as it is by design.

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8" }).trim();
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "sam-engine-push-gate-"));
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

test("engine push gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fixture();
  try {
    const task = queueEngineTask(f.sam, { actor: "trading", chatId: f.chatId, spec: "Fix the greeting export" });
    assert.equal(enginePushBlocker(listEngineTasks(f.sam), task.id), null);
    assert.equal(findEngineTaskForPush(f.sam, task.id).id, task.id);
    const done = updateEngineTask(f.sam, task.id, { status: "done" });
    assert.ok(done);
    assert.equal(enginePushBlocker(listEngineTasks(f.sam), task.id), null);
    assert.equal(findEngineTaskForPush(f.sam, task.id).status, "done");
  } finally { f.cleanup(); }
});

test("engine push gate: an unknown id refuses naming the registry, described by id, actor, and status only", () => {
  const f = fixture();
  try {
    const task = queueEngineTask(f.sam, { actor: "trading", chatId: f.chatId, spec: "the owner's secret spec wording" });
    const blocker = enginePushBlocker(listEngineTasks(f.sam), "deadbeef-0000");
    assert.equal(blocker, "Unknown engine task \"deadbeef-0000\". Engine tasks: " + task.id + " (actor \"trading\", status \"queued\")");
    assert.ok(!blocker!.includes("secret spec wording"));
    assert.throws(() => findEngineTaskForPush(f.sam, "deadbeef-0000"), new Error(blocker!));
  } finally { f.cleanup(); }
});

test("engine push gate: a folded id refuses with the fold correction", () => {
  const f = fixture();
  try {
    const task = queueEngineTask(f.sam, { actor: "trading", chatId: f.chatId, spec: "Fix the greeting export" });
    const folded = task.id.toUpperCase();
    const blocker = enginePushBlocker(listEngineTasks(f.sam), folded);
    assert.equal(blocker, "Unknown engine task \"" + folded + "\". Engine tasks: " + task.id + " (actor \"trading\", status \"queued\"). Did you mean \"" + task.id + "\"?");
    const unhyphenated = task.id.replace(/-/g, "");
    assert.ok(enginePushBlocker(listEngineTasks(f.sam), unhyphenated)!.endsWith("Did you mean \"" + task.id + "\"?"));
  } finally { f.cleanup(); }
});

test("engine push gate: an empty registry reads none", () => {
  const base = mkdtempSync(join(tmpdir(), "sam-engine-push-gate-empty-"));
  const sam = join(base, "home");
  mkdirSync(sam, { recursive: true });
  try {
    assert.equal(enginePushBlocker(listEngineTasks(sam), "deadbeef-0000"), "Unknown engine task \"deadbeef-0000\". Engine tasks: none");
    assert.throws(() => findEngineTaskForPush(sam, "deadbeef-0000"), /Engine tasks: none/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("engine push gate: a non-string value refuses with the value echoed, and getEngineTask keeps its null contract", () => {
  const f = fixture();
  try {
    const task = queueEngineTask(f.sam, { actor: "trading", chatId: f.chatId, spec: "Fix the greeting export" });
    assert.equal(
      enginePushBlocker(listEngineTasks(f.sam), 42),
      "Unknown engine task \"42\". Engine tasks: " + task.id + " (actor \"trading\", status \"queued\")",
    );
    assert.equal(getEngineTask(f.sam, "deadbeef-0000"), null);
  } finally { f.cleanup(); }
});
