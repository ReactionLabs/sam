import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  findParallelJob, getParallelJob, parallelJobBlocker,
  type ParallelJob,
} from "./parallel-coding.js";

// The parallel gate for the parallel show door:
// `sam parallel show <jobId>` rode getParallelJob directly
// with a raw id, so an unknown id - or a real job id
// typed folded (upper-case, or without its hyphens) -
// died on the bare "Unknown parallel job: X", echoing the
// value but naming no registry and offering no fold
// correction, at the door the owner uses to read back a
// job in full with its consolidated summary. The CLI door
// now resolves through parallelJobBlocker /
// findParallelJob (the ONE source over the parallel job
// registry for this door): an exact id in ANY state
// reads no blocker (show is a pure read, and a blocked
// or failed job stays inspectable); anything else
// refuses with the value echoed and the jobs named as
// the registry, each described ONLY by id, actor, and
// status (a job's spec, title, slice tasks, and result
// never enter a refusal), plus a fold correction when
// exactly one job id matches folded for case and
// separators. getParallelJob keeps its null contract
// for internal callers - the seam stays as it is by design.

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
  const root = mkdtempSync(join(tmpdir(), "sam-parallel-show-gate-"));
  seedRow(root, record(DONE_ID));
  seedRow(root, record(BLOCKED_ID, { status: "blocked", result: null }));
  return root;
}

function fullRegistry(): string {
  return DONE_ID + " (actor \"sam\", status \"done\"), " + BLOCKED_ID + " (actor \"sam\", status \"blocked\")";
}

test("parallel show gate: an exact done id reads no blocker and resolves", () => {
  const root = fresh();
  try {
    assert.equal(parallelJobBlocker(root, DONE_ID), null);
    const target = findParallelJob(root, DONE_ID);
    assert.equal(target.id, DONE_ID);
    assert.equal(target.status, "done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel show gate: an exact blocked id reads no blocker - a failed job stays inspectable", () => {
  const root = fresh();
  try {
    assert.equal(parallelJobBlocker(root, BLOCKED_ID), null);
    const target = findParallelJob(root, BLOCKED_ID);
    assert.equal(target.id, BLOCKED_ID);
    assert.equal(target.status, "blocked");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel show gate: an unknown id refuses naming the full registry, with no spec, title, or result", () => {
  const root = fresh();
  try {
    const blocker = parallelJobBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown parallel job \"deadbeef-0000\". Parallel jobs: " + fullRegistry());
    assert.throws(() => findParallelJob(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret owner"), "no spec enters a refusal");
    assert.ok(!(blocker as string).includes("secret title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret result"), "no result enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel show gate: a folded id is refused with the correction, upper-case and without hyphens", () => {
  const root = fresh();
  try {
    const folded = DONE_ID.toUpperCase();
    const blocker = parallelJobBlocker(root, folded);
    assert.equal(blocker, "Unknown parallel job \"" + folded + "\". Parallel jobs: " + fullRegistry() + ". Did you mean \"" + DONE_ID + "\"?");
    assert.throws(() => findParallelJob(root, folded), new Error(blocker as string));
    const noHyphens = BLOCKED_ID.replace(/-/g, "");
    assert.ok((parallelJobBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + BLOCKED_ID + "\"?"));
    assert.equal(parallelJobBlocker(root, DONE_ID), null, "the folded attempts changed nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel show gate: an empty registry reads none, and getParallelJob keeps its null contract", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-parallel-show-gate-"));
  try {
    assert.equal(parallelJobBlocker(root, "nope"), "Unknown parallel job \"nope\". Parallel jobs: none");
    assert.equal(getParallelJob(root, "nope"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
