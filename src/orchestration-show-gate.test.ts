import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  findOrchestrationJob, getJob, orchestrationJobBlocker,
  type OrchestrationJob,
} from "./orchestration.js";

// The orchestration gate for the orchestrate show door:
// `sam orchestrate show <jobId>` rode getJob directly
// with a raw id, so an unknown id - or a real job id
// typed folded (upper-case, or without its hyphens) -
// died on the bare "Unknown job: X", echoing the value
// but naming no registry and offering no fold
// correction, at the door the owner uses to read back a
// job's consolidated result and lane detail on ask. The
// CLI door now resolves through orchestrationJobBlocker
// / findOrchestrationJob (the ONE source over the job
// registry for this door): an exact id in ANY state
// reads no blocker (show is a pure read, and a blocked
// or failed job stays inspectable); anything else
// refuses with the value echoed and the jobs named as
// the registry, each described ONLY by id, profile, and
// status (a job's ask and consolidated result never
// enter a refusal), plus a fold correction when exactly
// one job id matches folded for case and separators.
// The blocker reads through readJobs directly.
// getJob keeps its null contract for internal callers -
// the seam stays as it is by design.

function record(id: string, extra: Partial<OrchestrationJob> = {}): OrchestrationJob {
  return {
    id, profile: "sam", ask: "secret owner ask", status: "done",
    consolidated: "secret consolidated result",
    createdAt: "2026-11-01T00:00:00.000Z", finishedAt: "2026-11-01T00:01:00.000Z",
    ...extra,
  };
}

function seedRow(root: string, item: OrchestrationJob): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const db = openDatabase(join(root, ".sam", "orchestration.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS orch_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
    db.prepare("INSERT OR REPLACE INTO orch_jobs (id, data) VALUES (?, ?)").run(item.id, JSON.stringify(item));
  } finally { db.close(); }
}

const DONE_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const BLOCKED_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "sam-orchestration-show-gate-"));
  seedRow(root, record(DONE_ID));
  seedRow(root, record(BLOCKED_ID, { status: "blocked", consolidated: null, finishedAt: null }));
  return root;
}

function fullRegistry(): string {
  return DONE_ID + " (profile \"sam\", status \"done\"), " + BLOCKED_ID + " (profile \"sam\", status \"blocked\")";
}

test("orchestration show gate: an exact done id reads no blocker and resolves", () => {
  const root = fresh();
  try {
    assert.equal(orchestrationJobBlocker(root, DONE_ID), null);
    const target = findOrchestrationJob(root, DONE_ID);
    assert.equal(target.id, DONE_ID);
    assert.equal(target.status, "done");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("orchestration show gate: an exact blocked id reads no blocker - a failed job stays inspectable", () => {
  const root = fresh();
  try {
    assert.equal(orchestrationJobBlocker(root, BLOCKED_ID), null);
    const target = findOrchestrationJob(root, BLOCKED_ID);
    assert.equal(target.id, BLOCKED_ID);
    assert.equal(target.status, "blocked");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("orchestration show gate: an unknown id refuses naming the full registry, with no ask or consolidated result", () => {
  const root = fresh();
  try {
    const blocker = orchestrationJobBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown job \"deadbeef-0000\". Jobs: " + fullRegistry());
    assert.throws(() => findOrchestrationJob(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret owner"), "no ask enters a refusal");
    assert.ok(!(blocker as string).includes("secret consolidated"), "no consolidated result enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("orchestration show gate: a folded id is refused with the correction, upper-case and without hyphens", () => {
  const root = fresh();
  try {
    const folded = DONE_ID.toUpperCase();
    const blocker = orchestrationJobBlocker(root, folded);
    assert.equal(blocker, "Unknown job \"" + folded + "\". Jobs: " + fullRegistry() + ". Did you mean \"" + DONE_ID + "\"?");
    assert.throws(() => findOrchestrationJob(root, folded), new Error(blocker as string));
    const noHyphens = BLOCKED_ID.replace(/-/g, "");
    assert.ok((orchestrationJobBlocker(root, noHyphens) as string).endsWith("Did you mean \"" + BLOCKED_ID + "\"?"));
    assert.equal(orchestrationJobBlocker(root, DONE_ID), null, "the folded attempts changed nothing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("orchestration show gate: an empty registry reads none, and getJob keeps its null contract", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-orchestration-show-gate-"));
  try {
    assert.equal(orchestrationJobBlocker(root, "nope"), "Unknown job \"nope\". Jobs: none");
    assert.equal(getJob(root, "nope"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
