import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  findParallelJobForPush, getParallelJob, parallelPushBlocker, proposeParallelPush,
  type ParallelJob,
} from "./parallel-coding.js";

// The parallel gate for the parallel push door:
// `sam parallel push <job-id>` rode proposeParallelPush
// with a raw id, and that function resolves it through
// getParallelJob and dies on the bare "Unknown parallel
// job: X", naming no registry and offering no fold
// correction, at the door the owner uses to propose
// pushing a finished job's sam/par-* branch (the
// proposal rides the ONE gate). Its siblings were gated
// first (coding push, engine push) and the show door
// carries its own gate. The CLI door now resolves
// through parallelPushBlocker / findParallelJobForPush
// (the ONE source over the parallel job registry for
// this door, following this module's parallelJobBlocker
// shape): an exact id in ANY state reads no blocker
// (resolution is not a state judgment -
// proposeParallelPush's own finished-job-with-a-branch
// check stays the ONE source for whether a resolved job
// can be proposed); anything else refuses with the value
// echoed and the parallel jobs named as the registry,
// each described ONLY by id, actor, and status (a job's
// spec, title, slice tasks, and result never enter a
// refusal), plus a fold correction when exactly one job
// id matches folded for case and separators.
// proposeParallelPush / getParallelJob keep their
// contracts for internal callers (the chat tool rides
// proposeParallelPush directly) - the seam stays as it
// is by design.

function record(id: string, extra: Partial<ParallelJob> = {}): ParallelJob {
  return {
    id, actor: "sam", chatId: "chat-secret", spec: "secret owner spec", title: "secret title",
    provider: null, status: "done",
    concurrency: 4, maxVerifyIterations: 2, sliceTimeoutMs: 600000,
    createdAt: "2026-11-01T00:00:00.000Z", startedAt: "2026-11-01T00:00:01.000Z", finishedAt: "2026-11-01T00:01:00.000Z",
    durationMs: 1000, baseSha: null, branch: "sam/par-secret", survey: null,
    slices: [], merges: [], verifyIterations: [], verification: null,
    review: null, result: "secret result", filesTouched: [],
    ...extra,
  };
}

function seedRow(root: string, item: ParallelJob): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "parallel.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS parallel_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    db.prepare("INSERT OR REPLACE INTO parallel_jobs (id, data) VALUES (?, ?)").run(item.id, JSON.stringify(item));
  } finally { db.close(); }
}

const DONE_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const BLOCKED_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "sam-parallel-push-gate-"));
  seedRow(root, record(DONE_ID));
  seedRow(root, record(BLOCKED_ID, { status: "blocked", result: null }));
  return root;
}

function fullRegistry(): string {
  return DONE_ID + " (actor \"sam\", status \"done\"), " + BLOCKED_ID + " (actor \"sam\", status \"blocked\")";
}

test("parallel push gate: an exact id reads no blocker and resolves in any state", () => {
  const root = fresh();
  try {
    assert.equal(parallelPushBlocker(root, DONE_ID), null);
    assert.equal(findParallelJobForPush(root, DONE_ID).id, DONE_ID);
    assert.equal(parallelPushBlocker(root, BLOCKED_ID), null);
    const blocked = findParallelJobForPush(root, BLOCKED_ID);
    assert.equal(blocked.id, BLOCKED_ID);
    assert.equal(blocked.status, "blocked");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel push gate: an unknown id refuses naming the registry, described by id, actor, and status only", () => {
  const root = fresh();
  try {
    const blocker = parallelPushBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown parallel job \"deadbeef-0000\". Parallel jobs: " + fullRegistry());
    assert.throws(() => findParallelJobForPush(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret owner"), "no spec enters a refusal");
    assert.ok(!(blocker as string).includes("secret title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret result"), "no result enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel push gate: a folded id refuses with the fold correction", () => {
  const root = fresh();
  try {
    const folded = DONE_ID.toUpperCase();
    const blocker = parallelPushBlocker(root, folded);
    assert.equal(blocker, "Unknown parallel job \"" + folded + "\". Parallel jobs: " + fullRegistry() + ". Did you mean \"" + DONE_ID + "\"?");
    assert.throws(() => findParallelJobForPush(root, folded), new Error(blocker as string));
    const noHyphens = BLOCKED_ID.replace(/-/g, "");
    assert.ok((parallelPushBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + BLOCKED_ID + "\"?"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel push gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-parallel-push-gate-"));
  try {
    assert.equal(parallelPushBlocker(root, "deadbeef-0000"), "Unknown parallel job \"deadbeef-0000\". Parallel jobs: none");
    assert.throws(() => findParallelJobForPush(root, "deadbeef-0000"), /Parallel jobs: none/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel push gate: a non-string value refuses with the value echoed, and the internal contracts stay", () => {
  const root = fresh();
  try {
    assert.equal(
      parallelPushBlocker(root, 42),
      "Unknown parallel job \"42\". Parallel jobs: " + fullRegistry(),
    );
    assert.equal(getParallelJob(root, "deadbeef-0000"), null);
    assert.throws(() => proposeParallelPush(root, "deadbeef-0000"), new Error("Unknown parallel job: deadbeef-0000"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
