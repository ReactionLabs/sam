import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { setCodeRoot } from "./code.js";
import { codingPushBlocker, findCodingTaskForPush, getCodingTask, listCodingTasks, queueCodingTask, updateCodingTask } from "./coding.js";

// The coding gate for the coding push door:
// `sam coding push <task-id>` rode
// listCodingTasks().find with a raw id in the CLI door
// itself, so an unknown id - or a real task id typed
// folded (upper-case, or without its hyphens) - died on
// the bare "Unknown coding task: <id>", naming no
// registry and offering no fold correction, at the door
// the owner uses to propose pushing a finished task's
// sam/<task> branch (the proposal rides the ONE gate).
// The CLI door now resolves through codingPushBlocker /
// findCodingTaskForPush (the ONE source over the coding
// task registry for this door, the blocker taking the
// registry list in the approvalInspectBlocker shape):
// an exact id in ANY state reads no blocker (resolution
// is not a state judgment - the door's own branch and
// pending-writes checks stay the ONE source for whether
// a resolved task can be proposed); anything else
// refuses with the value echoed and the coding tasks
// named as the registry, each described ONLY by id,
// actor, and status (a task's title, spec, and result
// never enter a refusal), plus a fold correction when
// exactly one task id matches folded for case and
// separators. listCodingTasks / getCodingTask keep
// their contracts for internal callers - the seam stays
// as it is by design.

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "sam-coding-push-gate-"));
  const sam = join(base, "home");
  const proj = join(base, "proj");
  mkdirSync(sam, { recursive: true });
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "proj", scripts: { build: "tsc -p .", test: "node --test" } }));
  setCodeRoot(sam, proj);
  return { base, sam };
}

function scratchChat(root: string): string {
  const db = new ChatStore(root);
  try { return db.create("Desk", null).id; } finally { db.close(); }
}

test("coding push gate: an exact id reads no blocker and resolves in any state", () => {
  const { base, sam } = fixture();
  try {
    const chatId = scratchChat(sam);
    const task = queueCodingTask(sam, { actor: "sam", chatId, spec: "Fix the greeting export" });
    assert.equal(codingPushBlocker(listCodingTasks(sam), task.id), null);
    assert.equal(findCodingTaskForPush(sam, task.id).id, task.id);
    const done = updateCodingTask(sam, task.id, { status: "done" });
    assert.ok(done);
    assert.equal(codingPushBlocker(listCodingTasks(sam), task.id), null);
    assert.equal(findCodingTaskForPush(sam, task.id).status, "done");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding push gate: an unknown id refuses naming the registry, described by id, actor, and status only", () => {
  const { base, sam } = fixture();
  try {
    const chatId = scratchChat(sam);
    const task = queueCodingTask(sam, { actor: "sam", chatId, spec: "the owner's secret spec wording" });
    const blocker = codingPushBlocker(listCodingTasks(sam), "deadbeef-0000");
    assert.equal(blocker, "Unknown coding task \"deadbeef-0000\". Coding tasks: " + task.id + " (actor \"sam\", status \"queued\")");
    assert.ok(!blocker!.includes("secret spec wording"));
    assert.throws(() => findCodingTaskForPush(sam, "deadbeef-0000"), new Error(blocker!));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding push gate: a folded id refuses with the fold correction", () => {
  const { base, sam } = fixture();
  try {
    const chatId = scratchChat(sam);
    const task = queueCodingTask(sam, { actor: "sam", chatId, spec: "Fix the greeting export" });
    const folded = task.id.toUpperCase();
    const blocker = codingPushBlocker(listCodingTasks(sam), folded);
    assert.equal(blocker, "Unknown coding task \"" + folded + "\". Coding tasks: " + task.id + " (actor \"sam\", status \"queued\"). Did you mean \"" + task.id + "\"?");
    const unhyphenated = task.id.replace(/-/g, "");
    assert.ok(codingPushBlocker(listCodingTasks(sam), unhyphenated)!.endsWith("Did you mean \"" + task.id + "\"?"));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding push gate: an empty registry reads none", () => {
  const { base, sam } = fixture();
  try {
    assert.equal(codingPushBlocker(listCodingTasks(sam), "deadbeef-0000"), "Unknown coding task \"deadbeef-0000\". Coding tasks: none");
    assert.throws(() => findCodingTaskForPush(sam, "deadbeef-0000"), /Coding tasks: none/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("coding push gate: a non-string value refuses with the value echoed, and getCodingTask keeps its null contract", () => {
  const { base, sam } = fixture();
  try {
    const chatId = scratchChat(sam);
    const task = queueCodingTask(sam, { actor: "sam", chatId, spec: "Fix the greeting export" });
    assert.equal(
      codingPushBlocker(listCodingTasks(sam), 42),
      "Unknown coding task \"42\". Coding tasks: " + task.id + " (actor \"sam\", status \"queued\")",
    );
    assert.equal(getCodingTask(sam, "deadbeef-0000"), null);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
