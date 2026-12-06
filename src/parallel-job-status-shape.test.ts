import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { assertParallelJobStatus, getParallelJob, listParallelJobs, parallelSummary, type ParallelJob } from "./parallel-coding.js";

// Parallel job status grading (gap found 2026-12-06,
// hourly run 05:04 EST, proven in that run's research):
// rowToJob cast each parsed row straight to ParallelJob,
// so BOTH classification fields on the record rode the
// fold ungraded - the job status and every slice's
// status - while status IS the store's classification:
// the drain works only exactly "queued", stale recovery
// fails only exactly "running", the MAX_OPEN_JOBS bound
// counts only exactly "queued" / "running", the push
// door accepts only exactly "done", parallelSummary
// counts by exact match, and the job summary plus the
// coordinator's result accounting count slices by exact
// "done" / "failed" / "conflicted". Beside one clean
// queued job, records stored with status "QUEUED", 42,
// and a stale "RUNNING" read back raw, the folded
// "QUEUED" job was invisible to the drain filter, the
// folded stale "RUNNING" job was invisible to stale
// recovery, the open count read 1 of the 3 stored open
// jobs, and a done job whose slice was stored "DONE"
// counted 0 of its 1 slices done. The readers now grade
// every record they return and a grade failure rides
// the store's validation exemption - a shape failure is
// not a store failure, so no parallel-store-failed line
// is ledgered for it. The stored value never enters the
// error: it is a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-parallel-job-status-shape-"));
}

function slice(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "a", task: "the task", files: [], branch: "sam/par-job-1-a", worktree: null,
    status: "queued", attempts: 0, changes: [], verification: null, durationMs: null,
    error: null, output: null, ...over,
  };
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "job-1", actor: "sam", chatId: "chat-1", spec: "do the things",
    title: "the things", provider: null, status: "queued", concurrency: 2,
    maxVerifyIterations: 1, sliceTimeoutMs: 60000,
    createdAt: "2026-12-06T00:00:00.000Z", startedAt: null, finishedAt: null,
    durationMs: null, baseSha: null, branch: "sam/par-job-1", survey: null,
    slices: [slice()], merges: [], verifyIterations: [], verification: null,
    review: null, result: null, filesTouched: [], ...over,
  };
}

/** Write records straight into the registry, the shape
 *  a pre-grade record or a hand edit leaves. */
function seedRecords(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "parallel.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS parallel_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    const ins = db.prepare("INSERT INTO parallel_jobs (id, data) VALUES (?, ?)");
    for (const r of rows) ins.run(String(r.id), JSON.stringify(r));
  } finally { db.close(); }
}

test("parallel-job-status-shape: the grade dies named on every job status outside the vocabulary", () => {
  for (const bad of ["QUEUED", "Queued", "RUNNING", "DONE", "pending", "complete", "", 42, 0, null, undefined, true, { s: "queued" }, ["queued"]]) {
    assert.throws(
      () => assertParallelJobStatus(record({ status: bad }) as never),
      /Parallel job status is not a known parallel status/,
    );
  }
  for (const good of ["queued", "running", "done", "blocked", "failed"]) {
    assert.doesNotThrow(() => assertParallelJobStatus(record({ status: good }) as never));
  }
});

test("parallel-job-status-shape: the grade dies named on every slice status outside the vocabulary", () => {
  for (const bad of ["QUEUED", "DONE", "Failed", "CONFLICTED", "blocked", "pending", "", 42, null, undefined]) {
    assert.throws(
      () => assertParallelJobStatus(record({ slices: [slice({ status: bad })] }) as never),
      /Parallel slice status is not a known parallel slice status/,
    );
  }
  for (const good of ["queued", "running", "done", "failed", "conflicted"]) {
    assert.doesNotThrow(() => assertParallelJobStatus(record({ slices: [slice({ status: good })] }) as never));
  }
});

test("parallel-job-status-shape: the grade's errors never carry the stored value", () => {
  assert.throws(
    () => assertParallelJobStatus(record({ status: "QUEUED-secret-value" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("QUEUED-secret-value"),
  );
  assert.throws(
    () => assertParallelJobStatus(record({ slices: [slice({ status: "DONE-secret-value" })] }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("DONE-secret-value"),
  );
});

test("parallel-job-status-shape: a folded queued job fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ id: "job-2", status: "QUEUED" })]);
    assert.throws(() => listParallelJobs(root), /Parallel job status is not a known parallel status/);
    assert.throws(() => parallelSummary(root), /Parallel job status is not a known parallel status/);
    // The grade rides the store's validation exemption:
    // a shape failure is not a store failure and ledgers
    // no parallel-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "parallel-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("parallel-job-status-shape: a misshapen status dies named at the single-job read, a clean registry reads back exactly, and a torn row keeps its standing contract", () => {
  const root = scratch();
  try {
    seedRecords(root, [record({ status: 42 })]);
    assert.throws(() => getParallelJob(root, "job-1"), /Parallel job status is not a known parallel status/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const foldedSlice = scratch();
  try {
    seedRecords(foldedSlice, [record({ status: "done", slices: [slice({ status: "DONE" })] })]);
    assert.throws(() => getParallelJob(foldedSlice, "job-1"), /Parallel slice status is not a known parallel slice status/);
    assert.throws(() => listParallelJobs(foldedSlice), /Parallel slice status is not a known parallel slice status/);
  } finally { rmSync(foldedSlice, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRecords(clean, [
      record(),
      record({ id: "job-2", status: "running", startedAt: "2026-12-06T00:01:00.000Z" }),
      record({ id: "job-3", status: "done", slices: [slice({ status: "done" })] }),
      record({ id: "job-4", status: "blocked" }),
      record({ id: "job-5", status: "failed", slices: [slice({ status: "conflicted" })] }),
    ]);
    const items = listParallelJobs(clean) as ParallelJob[];
    assert.equal(items.length, 5);
    assert.deepEqual(items.map(j => j.status), ["queued", "running", "done", "blocked", "failed"]);
    const summary = parallelSummary(clean);
    assert.deepEqual(
      { queued: summary.queued, running: summary.running, done: summary.done, blocked: summary.blocked, failed: summary.failed },
      { queued: 1, running: 1, done: 1, blocked: 1, failed: 1 },
    );
    assert.equal(getParallelJob(clean, "job-3")?.status, "done");
    assert.equal(getParallelJob(clean, "no-such-job"), null);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "parallel-store-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
  const torn = scratch();
  try {
    mkdirSync(join(torn, ".sam"), { recursive: true });
    const db = openDatabase(join(torn, ".sam", "parallel.db"));
    try {
      db.exec("CREATE TABLE IF NOT EXISTS parallel_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
      db.prepare("INSERT INTO parallel_jobs (id, data) VALUES (?, ?)").run("torn-1", "{not json");
      db.prepare("INSERT INTO parallel_jobs (id, data) VALUES (?, ?)").run("job-1", JSON.stringify(record()));
    } finally { db.close(); }
    const items = listParallelJobs(torn) as ParallelJob[];
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "job-1");
  } finally { rmSync(torn, { recursive: true, force: true }); }
});
