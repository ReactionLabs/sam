// Recorded graph executions for the durable task graph (#108): a
// fixture is a declarative graph plus a scripted outcome per node
// attempt, and replaying it runs the real executor against scripted
// workers and compares the recorded event sequence and final states.
// Fixtures are how a graph execution becomes evidence: the same
// fixture replays byte-identically (at concurrency 1 the executor's
// order is total), so a change in the recorded sequence is a change
// in behavior, named in the test that goes red.
import { addEdge, addNode, createGraph, listGraphEvents, registerTaskKind, runGraph, type TaskEdgeType, type TaskGraphEvent, type TaskNode, type TaskWorker } from "./task-graph.js";

registerTaskKind({ name: "stub", input: { label: "string" }, output: { result: "string" } });

export type ScriptedOutcome = { output: Record<string, unknown> } | { error: string };
export interface TaskGraphFixture {
  name: string;
  nodes: Array<{ key: string; maxAttempts?: number }>;
  edges: Array<{ from: string; to: string; type: TaskEdgeType; via?: string }>;
  script: Record<string, ScriptedOutcome[]>;
  concurrency?: number;
  expect: {
    graphStatus: string;
    nodeStatuses: Record<string, string>;
    eventTypes: string[];
  };
}

/** A worker that plays a fixture's script: attempt n of a node takes
 *  script entry n (the last entry repeats), so a node scripted
 *  [error, output] fails once and lands on its replacement attempt,
 *  exactly the orchestration layer's retire-and-replace shape. */
export function scriptedWorker(script: Record<string, ScriptedOutcome[]>, seen?: Map<string, Record<string, unknown>>): TaskWorker {
  const attempts = new Map<string, number>();
  return async (node, inputs) => {
    if (seen) seen.set(node.key, inputs);
    const entries = script[node.key];
    if (!entries || entries.length === 0) throw new Error("Fixture has no script for node " + node.key);
    const n = attempts.get(node.key) ?? 0;
    attempts.set(node.key, n + 1);
    const entry = entries[Math.min(n, entries.length - 1)];
    if ("error" in entry) throw new Error(entry.error);
    return entry.output;
  };
}

export async function replayFixture(root: string, fixture: TaskGraphFixture): Promise<{ graphStatus: string; nodes: TaskNode[]; events: TaskGraphEvent[]; inputs: Map<string, Record<string, unknown>> }> {
  const graph = createGraph(root, { name: "fixture " + fixture.name });
  for (const node of fixture.nodes) addNode(root, graph.id, { key: node.key, kind: "stub", input: { label: node.key }, maxAttempts: node.maxAttempts });
  for (const edge of fixture.edges) addEdge(root, graph.id, edge);
  const inputs = new Map<string, Record<string, unknown>>();
  const { graph: closed, nodes } = await runGraph(root, graph.id, scriptedWorker(fixture.script, inputs), { concurrency: fixture.concurrency ?? 1 });
  const events = listGraphEvents(root, graph.id);
  return { graphStatus: closed.status, nodes, events, inputs };
}

// A node whose worker never lands: it fails its attempts, its
// dependent is blocked by name, and the graph closes partial on the
// strength of the one node that did land.
export const FAILED_NODE_FIXTURE: TaskGraphFixture = {
  name: "failed-node",
  nodes: [{ key: "gather" }, { key: "flaky" }, { key: "publish" }],
  edges: [
    { from: "publish", to: "gather", type: "depends-on" },
    { from: "publish", to: "flaky", type: "depends-on" },
  ],
  script: {
    gather: [{ output: { result: "gathered" } }],
    flaky: [{ error: "worker died" }, { error: "worker died again" }],
    publish: [{ output: { result: "published" } }],
  },
  expect: {
    graphStatus: "partial",
    nodeStatuses: { gather: "done", flaky: "failed", publish: "blocked" },
    eventTypes: ["graph-created", "node-added", "node-added", "node-added", "edge-added", "edge-added", "node-started", "node-retry", "node-started", "node-failed", "node-blocked", "node-started", "node-done", "graph-closed"],
  },
};

// The diamond: one source, two parallel middles, one join. The join
// receives both middles' outputs under their produces keys, and the
// recorded sequence shows the middles running in key order at
// concurrency 1.
export const DIAMOND_FIXTURE: TaskGraphFixture = {
  name: "diamond",
  nodes: [{ key: "source" }, { key: "left" }, { key: "right" }, { key: "join" }],
  edges: [
    { from: "left", to: "source", type: "depends-on" },
    { from: "right", to: "source", type: "depends-on" },
    { from: "left", to: "join", type: "produces", via: "from-left" },
    { from: "right", to: "join", type: "produces", via: "from-right" },
  ],
  script: {
    source: [{ output: { result: "seed" } }],
    left: [{ output: { result: "L" } }],
    right: [{ output: { result: "R" } }],
    join: [{ output: { result: "joined" } }],
  },
  expect: {
    graphStatus: "done",
    nodeStatuses: { source: "done", left: "done", right: "done", join: "done" },
    eventTypes: ["graph-created", "node-added", "node-added", "node-added", "node-added", "edge-added", "edge-added", "edge-added", "edge-added", "node-started", "node-done", "node-started", "node-done", "node-started", "node-done", "node-started", "node-done", "graph-closed"],
  },
};
