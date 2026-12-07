import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addEdge, addNode, createGraph, getGraph, graphFromOrchestrationJob, listEdges, listGraphEvents,
  listGraphs, listNodes, registerTaskKind, runGraph, taskKindNames,
  type TaskWorker,
} from "./task-graph.js";
import { planJob } from "./orchestration.js";
import { openDatabase } from "./sqlite.js";

registerTaskKind({ name: "stub", input: { label: "string" }, output: { result: "string" } });

function freshRoot(): string { return mkdtempSync(join(tmpdir(), "tgraph-")); }
function node(root: string, graphId: string, key: string, extra?: { maxAttempts?: number }) {
  return addNode(root, graphId, { key, kind: "stub", input: { label: key }, maxAttempts: extra?.maxAttempts });
}
const okWorker: TaskWorker = async n => ({ result: "did " + n.key });

test("the five lane kinds are the graph's built-in typed kinds", () => {
  for (const kind of ["research", "build", "verify", "coordinate", "general"]) assert.ok(taskKindNames().includes(kind), kind);
  const root = freshRoot();
  const graph = createGraph(root, { name: "kinds" });
  const lane = addNode(root, graph.id, { key: "scout", kind: "research", input: { goal: "g", doneLooksLike: "d", notDoneLooksLike: "n", landsAt: "report" } });
  assert.equal(lane.status, "waiting");
  assert.throws(() => addNode(root, graph.id, { key: "bad", kind: "research", input: { goal: "g" } }), /does not match the research input shape/);
  assert.throws(() => addNode(root, graph.id, { key: "bad2", kind: "research", input: { goal: "g", doneLooksLike: "d", notDoneLooksLike: "n", landsAt: "r", extra: 1 } }), /does not match the research input shape/);
});

test("write doors refuse unknown kinds, duplicate keys, and bad shapes by name", () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "doors" });
  assert.throws(() => addNode(root, graph.id, { key: "a", kind: "nope", input: {} }), /unregistered kind/);
  assert.throws(() => addNode(root, graph.id, { key: "Bad Key", kind: "stub", input: { label: "x" } }), /simple key/);
  assert.throws(() => addNode(root, graph.id, { key: "a", kind: "stub", input: { label: 42 } }), /does not match the stub input shape/);
  node(root, graph.id, "a");
  assert.throws(() => node(root, graph.id, "a"), /keys must be unique/);
  assert.throws(() => addEdge(root, graph.id, { from: "a", to: "ghost", type: "depends-on" }), /unknown node/);
  assert.throws(() => addEdge(root, graph.id, { from: "a", to: "a", type: "depends-on" }), /cannot depend on itself/);
});

test("a cycle is refused at write time with the cycle named, before anything persists", () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "cycle" });
  node(root, graph.id, "a"); node(root, graph.id, "b"); node(root, graph.id, "c");
  addEdge(root, graph.id, { from: "a", to: "b", type: "depends-on" });
  addEdge(root, graph.id, { from: "b", to: "c", type: "depends-on" });
  assert.throws(() => addEdge(root, graph.id, { from: "c", to: "a", type: "depends-on" }), /would create a cycle: b -> a -> c -> b/);
  // The refused edge left no record: the graph still holds exactly two edges.
  assert.equal(listEdges(root, graph.id).length, 2);
  // The same cycle spelled through another edge type is refused too:
  // the standing pairs are (b before a) and (c before b); a blocks edge
  // a->c adds (a before c), closing a -> c -> b -> a.
  assert.throws(() => addEdge(root, graph.id, { from: "a", to: "c", type: "blocks" }), /would create a cycle/);
  assert.equal(listEdges(root, graph.id).length, 2);
});

test("stored records are graded at read: a misshapen node status dies named", () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "grade" });
  const n = node(root, graph.id, "a");
  const db = openDatabase(join(root, ".sam", "task-graph.db"));
  try {
    const row = db.prepare("SELECT data FROM graph_nodes WHERE id = ?").get(n.id) as { data: string };
    const record = JSON.parse(row.data) as Record<string, unknown>;
    record.status = "WORKING";
    db.prepare("UPDATE graph_nodes SET data = ? WHERE id = ?").run(JSON.stringify(record), n.id);
  } finally { db.close(); }
  assert.throws(() => listNodes(root, graph.id), /Task graph node status is not a known task graph node status/);
});

test("runGraph honors dependencies, delivers produced outputs, and closes done", async () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "run" });
  node(root, graph.id, "first"); node(root, graph.id, "second");
  addEdge(root, graph.id, { from: "first", to: "second", type: "produces", via: "upstream" });
  const order: string[] = [];
  let secondInputs: Record<string, unknown> | null = null;
  const worker: TaskWorker = async (n, inputs) => {
    order.push(n.key);
    if (n.key === "second") secondInputs = inputs;
    return { result: "out-" + n.key };
  };
  const { graph: closed, nodes } = await runGraph(root, graph.id, worker, { concurrency: 5 });
  assert.equal(closed.status, "done");
  assert.deepEqual(order, ["first", "second"]);
  assert.deepEqual(secondInputs, { upstream: { result: "out-first" } });
  assert.ok(nodes.every(n => n.status === "done" && n.attempts === 1));
  assert.equal(getGraph(root, graph.id)?.status, "done");
});

test("a worker output that misses the kind's output shape fails the node by name", async () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "shape" });
  node(root, graph.id, "a", { maxAttempts: 1 });
  const bad: TaskWorker = async () => ({ wrong: "shape" });
  const { nodes } = await runGraph(root, graph.id, bad);
  assert.equal(nodes[0].status, "failed");
  assert.match(nodes[0].error ?? "", /does not match the stub output shape/);
});

test("completed nodes are never re-executed on a re-run", async () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "once" });
  node(root, graph.id, "a"); node(root, graph.id, "b");
  addEdge(root, graph.id, { from: "b", to: "a", type: "depends-on" });
  let calls = 0;
  const counting: TaskWorker = async n => { calls += 1; return { result: n.key }; };
  await runGraph(root, graph.id, counting);
  assert.equal(calls, 2);
  const again = await runGraph(root, graph.id, counting);
  assert.equal(calls, 2);
  assert.equal(again.graph.status, "done");
});

test("concurrency is a run parameter with a named refusal outside 1..64", async () => {
  const root = freshRoot();
  const graph = createGraph(root, { name: "conc" });
  node(root, graph.id, "a");
  await assert.rejects(() => runGraph(root, graph.id, okWorker, { concurrency: 0 }), /concurrency must be an integer from 1 to 64/);
  await assert.rejects(() => runGraph(root, graph.id, okWorker, { concurrency: 2.5 }), /concurrency must be an integer from 1 to 64/);
});

test("graphFromOrchestrationJob projects lanes and dependsOn names onto typed nodes and edges", () => {
  const root = freshRoot();
  const { job } = planJob(root, {
    ask: "project me",
    lanes: [
      { name: "scout", kind: "research", goal: "g1", doneLooksLike: "d1", notDoneLooksLike: "n1", landsAt: "the report" },
      { name: "write", kind: "build", goal: "g2", doneLooksLike: "d2", notDoneLooksLike: "n2", landsAt: "out.md in the workspace", dependsOn: ["scout"] },
    ],
  });
  const { graph, nodes, edges } = graphFromOrchestrationJob(root, job.id);
  assert.equal(nodes.length, 2);
  assert.equal(nodes.find(n => n.key === "write")?.kind, "build");
  assert.deepEqual(edges.map(e => [e.from, e.to, e.type]), [["write", "scout", "depends-on"]]);
  assert.equal(listGraphs(root, "sam").length, 1);
  assert.ok(listGraphEvents(root, graph.id).some(e => e.type === "graph-created"));
  assert.throws(() => graphFromOrchestrationJob(root, "no-such-job"), /Unknown orchestration job/);
});
