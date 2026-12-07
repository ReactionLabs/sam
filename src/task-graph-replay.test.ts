import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addEdge, addNode, createGraph, listGraphEvents, listNodes, runGraph, type TaskWorker,
} from "./task-graph.js";
import {
  DIAMOND_FIXTURE, FAILED_NODE_FIXTURE, replayFixture, scriptedWorker,
} from "./task-graph-fixtures.js";

function freshRoot(): string { return mkdtempSync(join(tmpdir(), "tgraph-replay-")); }

test("replay fixture: the failed node, its blocked dependent, the partial close", async () => {
  const root = freshRoot();
  const { graphStatus, nodes, events } = await replayFixture(root, FAILED_NODE_FIXTURE);
  assert.equal(graphStatus, FAILED_NODE_FIXTURE.expect.graphStatus);
  const statuses = Object.fromEntries(nodes.map(n => [n.key, n.status]));
  assert.deepEqual(statuses, FAILED_NODE_FIXTURE.expect.nodeStatuses);
  assert.deepEqual(events.map(e => e.type), FAILED_NODE_FIXTURE.expect.eventTypes);
  const flaky = nodes.find(n => n.key === "flaky");
  assert.equal(flaky?.attempts, 2);
  assert.match(nodes.find(n => n.key === "publish")?.error ?? "", /Dependency flaky did not land/);
});

test("replay fixture: the diamond, with both produced outputs at the join", async () => {
  const root = freshRoot();
  const { graphStatus, nodes, events, inputs } = await replayFixture(root, DIAMOND_FIXTURE);
  assert.equal(graphStatus, DIAMOND_FIXTURE.expect.graphStatus);
  assert.deepEqual(Object.fromEntries(nodes.map(n => [n.key, n.status])), DIAMOND_FIXTURE.expect.nodeStatuses);
  assert.deepEqual(events.map(e => e.type), DIAMOND_FIXTURE.expect.eventTypes);
  assert.deepEqual(inputs.get("join"), { "from-left": { result: "L" }, "from-right": { result: "R" } });
});

test("replay is deterministic: the same fixture records the same event sequence twice", async () => {
  const first = await replayFixture(freshRoot(), DIAMOND_FIXTURE);
  const second = await replayFixture(freshRoot(), DIAMOND_FIXTURE);
  assert.deepEqual(second.events.map(e => [e.type, e.nodeKey]), first.events.map(e => [e.type, e.nodeKey]));
});

test("restart mid-graph: an orphaned running node resumes, a completed node never re-runs", async () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "restart" });
  addNode(root, graph.id, { key: "early", kind: "stub", input: { label: "early" } });
  addNode(root, graph.id, { key: "victim", kind: "stub", input: { label: "victim" } });
  const calls = new Map<string, number>();
  // Executor A: "early" lands; "victim" starts and its worker never
  // settles - the process-death shape. A is abandoned, never awaited.
  const hangingWorker: TaskWorker = async n => {
    calls.set(n.key, (calls.get(n.key) ?? 0) + 1);
    if (n.key === "victim") return new Promise<Record<string, unknown>>(() => { /* never settles */ });
    return { result: "done-" + n.key };
  };
  const abandoned = runGraph(root, graph.id, hangingWorker, { executorId: "executor-a" });
  void abandoned;
  // A's claims persist synchronously up to its first await; one tick
  // lets early's settle land. By here the store shows the crash state:
  // victim running under A's stamp, early done.
  await new Promise(r => setImmediate(r));
  const atCrash = listNodes(root, graph.id);
  assert.equal(atCrash.find(n => n.key === "early")?.status, "done");
  const victimAtCrash = atCrash.find(n => n.key === "victim");
  assert.equal(victimAtCrash?.status, "running");
  assert.equal(victimAtCrash?.executorId, "executor-a");
  assert.equal(victimAtCrash?.attempts, 1);

  // Executor B resumes the same graph: the sweep fences A's orphan
  // back to waiting, then B runs it to done. Early is not re-run.
  const finishingWorker: TaskWorker = async n => {
    calls.set(n.key, (calls.get(n.key) ?? 0) + 1);
    return { result: "done-" + n.key };
  };
  const { graph: closed, nodes } = await runGraph(root, graph.id, finishingWorker, { executorId: "executor-b" });
  assert.equal(closed.status, "done");
  assert.equal(calls.get("early"), 1);
  assert.equal(calls.get("victim"), 2); // one lost attempt under A, one landed under B
  const victim = nodes.find(n => n.key === "victim");
  assert.equal(victim?.status, "done");
  assert.equal(victim?.attempts, 2);
  const types = listGraphEvents(root, graph.id).map(e => e.type);
  assert.ok(types.includes("node-orphaned"));
});

test("restart with attempts spent: the orphan fails by name instead of replaying", async () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "restart-spent" });
  addNode(root, graph.id, { key: "victim", kind: "stub", input: { label: "victim" }, maxAttempts: 1 });
  addNode(root, graph.id, { key: "after", kind: "stub", input: { label: "after" } });
  addEdge(root, graph.id, { from: "after", to: "victim", type: "depends-on" });
  const hangingWorker: TaskWorker = async () => new Promise<Record<string, unknown>>(() => { /* never settles */ });
  const hanging = runGraph(root, graph.id, hangingWorker, { executorId: "executor-a" });
  void hanging;
  assert.equal(listNodes(root, graph.id).find(n => n.key === "victim")?.status, "running");
  let ran = 0;
  const countingWorker: TaskWorker = async n => { ran += 1; return { result: n.key }; };
  const { graph: closed, nodes } = await runGraph(root, graph.id, countingWorker, { executorId: "executor-b" });
  assert.equal(ran, 0); // the spent node is fenced, its dependent blocked; nothing replays
  assert.equal(closed.status, "failed");
  const victim = nodes.find(n => n.key === "victim");
  assert.equal(victim?.status, "failed");
  assert.match(victim?.error ?? "", /Executor ended mid-node and its attempts are spent/);
  assert.equal(nodes.find(n => n.key === "after")?.status, "blocked");
});

test("scripted worker: a node scripted to fail once lands on its second attempt", async () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "retry" });
  addNode(root, graph.id, { key: "flaky", kind: "stub", input: { label: "flaky" } });
  const worker = scriptedWorker({ flaky: [{ error: "boom" }, { output: { result: "landed" } }] });
  const { graph: closed, nodes } = await runGraph(root, graph.id, worker);
  assert.equal(closed.status, "done");
  assert.equal(nodes[0].attempts, 2);
  assert.deepEqual(nodes[0].output, { result: "landed" });
});
