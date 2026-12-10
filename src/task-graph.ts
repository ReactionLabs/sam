// The durable typed task graph (#108): the substrate under the
// orchestration layer. Program G's orchestration (orchestration.ts)
// decomposes an ask into lanes and runs them in waves of two inside
// the calling process. Its records are durable - jobs and lanes are
// rows in orchestration.db - but its EXECUTION is not: runJob's wave
// loop lives in one process, and when that process dies mid-job the
// job record reads "running" forever. The sub-agent registry fences
// the orphaned worker as interrupted, but nothing rescans the job,
// so its lanes sit in "working" / "planned" with no resume and no
// clean failure. The wave API also takes its dependencies as lane
// NAMES (untyped edges), caps concurrency at a module constant, and
// discovers dependency cycles only at run close, after the plan was
// accepted.
//
// This module is the evolution of that layer, not a second system
// beside it:
// - A graph NODE generalizes a lane: the five lane kinds are the
//   graph's built-in typed node kinds, each with a declared input
//   and output shape. Inputs are graded at write; stored records are
//   graded at read, in the codebase's stored-shape discipline (a
//   misshapen record dies named at the read seam, shape only, never
//   a value). Callers may register further kinds; a kind removed
//   after a node names it leaves the record readable (the lane-kind
//   precedent), so read grading applies a kind's shape only while
//   the kind is registered.
// - EDGES are typed and stored as records, not name lists:
//   depends-on (the source runs only after the target completes),
//   blocks (the source must complete before the target starts), and
//   produces (the source completes first and its output reaches the
//   target's worker under a declared key). All three induce the
//   same precedence relation, and a cycle in that relation is
//   REFUSED AT WRITE TIME with the cycle named - a graph that
//   cannot run is never persisted.
// - EXECUTION is durable. Every transition is persisted through the
//   one openDatabase door before the worker it describes is awaited.
//   A node is claimed (waiting -> running, attempt counted, stamped
//   with the executor's id) in one synchronous step, so a completed
//   node is never executed twice: its output is a stored record the
//   next executor reads, not work it repeats. A node found running
//   under a dead executor's stamp is an orphan: it returns to
//   waiting for its next attempt, or fails by name when its
//   attempts are spent. Nothing is silently lost and nothing
//   terminal is ever re-run; a resumed graph ends with every node
//   done, failed, or blocked, each with its reason on the record.
// - Concurrency is a run parameter (default 2, the wave layer's
//   standing cap), not a constant.
//
// The layering is explicit: orchestration's planJob / runJob /
// orchestrate remain the owner-facing wave API - done-shapes,
// worker hiring, verification, the consolidated result - and ride
// this graph as their durable dependency substrate (see
// graphFromOrchestrationJob, the one-directional projection of a
// planned job's lanes and dependsOn names onto typed nodes and
// edges). The graph itself hires nobody, verifies nothing, and
// widens no permission: it is structure and durability only.
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";
import { getJob, listLanes, LANE_KINDS, type LaneKind } from "./orchestration.js";

// ---------------------------------------------------------------- kinds

export type TaskFieldType = "string" | "number" | "boolean" | "string[]" | "number[]" | "boolean[]" | "json";
export type TaskShape = Record<string, TaskFieldType>;

export interface TaskKindSpec { name: string; input: TaskShape; output: TaskShape }

const TASK_KINDS = new Map<string, TaskKindSpec>();

/** Register (or replace) a typed node kind. A kind name follows the
 *  lane-name discipline: lowercase, dashes, so a kind is addressable
 *  in a spec file exactly the way a lane is. */
export function registerTaskKind(spec: TaskKindSpec): void {
  if (!spec || typeof spec.name !== "string" || !/^[a-z][a-z0-9-]{0,40}$/.test(spec.name)) throw new Error("Task kind needs a simple name (lowercase, dashes)");
  for (const [label, shape] of [["input", spec.input], ["output", spec.output]] as const) {
    if (!shape || typeof shape !== "object" || Array.isArray(shape)) throw new Error("Task kind " + spec.name + " has no " + label + " shape");
    for (const [field, type] of Object.entries(shape)) {
      if (!["string", "number", "boolean", "string[]", "number[]", "boolean[]", "json"].includes(type as string)) throw new Error("Task kind " + spec.name + " " + label + " field " + field + " has an unknown type");
    }
  }
  TASK_KINDS.set(spec.name, { name: spec.name, input: { ...spec.input }, output: { ...spec.output } });
}
export function taskKind(name: string): TaskKindSpec | null { return TASK_KINDS.get(name) ?? null; }
export function taskKindNames(): string[] { return [...TASK_KINDS.keys()]; }

// The five lane kinds are the graph's built-in kinds: a lane's
// done-shape is the node input, and a lane's landed result is the
// node output. This is the seam where the wave layer's vocabulary
// becomes the graph's type registry.
const LANE_NODE_INPUT: TaskShape = { goal: "string", doneLooksLike: "string", notDoneLooksLike: "string", landsAt: "string" };
const LANE_NODE_OUTPUT: TaskShape = { result: "string" };
for (const kind of LANE_KINDS) registerTaskKind({ name: kind, input: LANE_NODE_INPUT, output: LANE_NODE_OUTPUT });

function fieldMatches(type: TaskFieldType, value: unknown): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "string[]": return Array.isArray(value) && value.every(v => typeof v === "string");
    case "number[]": return Array.isArray(value) && value.every(v => typeof v === "number" && Number.isFinite(v));
    case "boolean[]": return Array.isArray(value) && value.every(v => typeof v === "boolean");
    case "json": return value !== undefined;
  }
}
/** True when value is a plain object carrying every declared field
 *  at its declared type. Extra fields are the WRITE door's concern
 *  (gradeTaskShapeStrict); the read grade checks the declared shape
 *  only, so a record written by a newer shape stays readable. */
export function gradeTaskShape(shape: TaskShape, value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.entries(shape).every(([field, type]) => fieldMatches(type, record[field]));
}
function gradeTaskShapeStrict(shape: TaskShape, value: unknown): boolean {
  if (!gradeTaskShape(shape, value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).every(field => field in shape);
}

// ---------------------------------------------------------------- records

export type TaskGraphStatus = "open" | "running" | "done" | "partial" | "failed";
export type TaskNodeStatus = "waiting" | "running" | "done" | "failed" | "blocked";
export type TaskEdgeType = "depends-on" | "blocks" | "produces";

export interface TaskGraph {
  id: string; name: string; profile: string; status: TaskGraphStatus;
  createdAt: string; updatedAt: string; finishedAt: string | null;
}
export interface TaskNode {
  id: string; graphId: string; key: string; kind: string;
  input: Record<string, unknown>; output: Record<string, unknown> | null;
  status: TaskNodeStatus; attempts: number; maxAttempts: number;
  executorId: string | null; error: string | null;
  createdAt: string; updatedAt: string; startedAt: string | null; finishedAt: string | null;
}
export interface TaskEdge {
  id: string; graphId: string; from: string; to: string; type: TaskEdgeType; via: string | null;
  createdAt: string;
}
export interface TaskGraphEvent {
  id: string; graphId: string; nodeKey: string | null; type: string; detail: string | null; at: string;
}

const TASK_GRAPH_STATUSES: readonly TaskGraphStatus[] = ["open", "running", "done", "partial", "failed"];
const TASK_NODE_STATUSES: readonly TaskNodeStatus[] = ["waiting", "running", "done", "failed", "blocked"];
const TASK_EDGE_TYPES: readonly TaskEdgeType[] = ["depends-on", "blocks", "produces"];
export const TASK_GRAPH_DEFAULT_MAX_ATTEMPTS = 2;
export const TASK_GRAPH_DEFAULT_CONCURRENCY = 2;

const TASK_GRAPH_VALIDATION = [
  /^Task graph status is not a known task graph status$/,
  /^Task graph node status is not a known task graph node status$/,
  /^Task graph edge type is not a known task graph edge type$/,
  /^Task graph node input does not match its kind's input shape$/,
  /^Task graph node output does not match its kind's output shape$/,
];
function isTaskGraphValidation(error: unknown): boolean {
  return error instanceof Error && TASK_GRAPH_VALIDATION.some(re => re.test(error.message));
}

export function assertTaskGraphRecord(record: TaskGraph): void {
  if (typeof record.status !== "string" || !(TASK_GRAPH_STATUSES as readonly string[]).includes(record.status)) throw Error("Task graph status is not a known task graph status");
}
export function assertTaskNodeRecord(record: TaskNode): void {
  if (typeof record.status !== "string" || !(TASK_NODE_STATUSES as readonly string[]).includes(record.status)) throw Error("Task graph node status is not a known task graph node status");
  const spec = typeof record.kind === "string" ? TASK_KINDS.get(record.kind) : undefined;
  if (spec) {
    if (!gradeTaskShape(spec.input, record.input)) throw Error("Task graph node input does not match its kind's input shape");
    if (record.output !== null && record.output !== undefined && !gradeTaskShape(spec.output, record.output)) throw Error("Task graph node output does not match its kind's output shape");
  }
}
export function assertTaskEdgeRecord(record: TaskEdge): void {
  if (typeof record.type !== "string" || !(TASK_EDGE_TYPES as readonly string[]).includes(record.type)) throw Error("Task graph edge type is not a known task graph edge type");
}

// ---------------------------------------------------------------- store

function dbFile(root: string): string { return join(resolve(root), ".sam", "task-graph.db"); }
export function taskGraphStoreExists(root: string): boolean { return existsSync(dbFile(root)); }

export function taskGraphFailureSummary(phase: "read" | "write", reason: string): string {
  return "Task graph store " + phase + " failed: " + reason.slice(0, 160);
}
function recordStoreFailure(root: string, phase: "read" | "write", error: unknown): void {
  if (isTaskGraphValidation(error)) return;
  try { recordActivity(root, "sam", "task-graph-failed", taskGraphFailureSummary(phase, errorReason(error))); } catch { /* the ledger must never mask the store error */ }
}

function openStore(root: string): Database.Database {
  mkdirSync(join(resolve(root), ".sam"), { recursive: true });
  const db = openDatabase(dbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS graph_graphs (id TEXT PRIMARY KEY, data TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS graph_nodes (id TEXT PRIMARY KEY, graph_id TEXT NOT NULL, data TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS graph_edges (id TEXT PRIMARY KEY, graph_id TEXT NOT NULL, data TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS graph_events (id TEXT PRIMARY KEY, graph_id TEXT NOT NULL, data TEXT NOT NULL);");
  return db;
}
function readRows<T>(root: string, sql: string, params: unknown[], grade: (record: T) => void): T[] {
  if (!taskGraphStoreExists(root)) return [];
  const db = openStore(root);
  try {
    return (db.prepare(sql).all(...params) as Array<{ data: string }>)
      .map(row => { try { return JSON.parse(row.data) as T; } catch { return null; } })
      .filter((r): r is T => r !== null)
      .map(r => { grade(r); return r; });
  } catch (error) { recordStoreFailure(root, "read", error); throw error; } finally { db.close(); }
}
function putRow(root: string, sql: string, params: unknown[]): void {
  const db = openStore(root);
  try { db.prepare(sql).run(...params); }
  catch (error) { recordStoreFailure(root, "write", error); throw error; } finally { db.close(); }
}
function putGraphRow(root: string, graph: TaskGraph): void {
  putRow(root, "INSERT OR REPLACE INTO graph_graphs (id, data) VALUES (?, ?)", [graph.id, JSON.stringify(graph)]);
}
function putNodeRow(root: string, node: TaskNode): void {
  putRow(root, "INSERT OR REPLACE INTO graph_nodes (id, graph_id, data) VALUES (?, ?, ?)", [node.id, node.graphId, JSON.stringify(node)]);
}
function putEdgeRow(root: string, edge: TaskEdge): void {
  putRow(root, "INSERT OR REPLACE INTO graph_edges (id, graph_id, data) VALUES (?, ?, ?)", [edge.id, edge.graphId, JSON.stringify(edge)]);
}
function appendEvent(root: string, graphId: string, nodeKey: string | null, type: string, detail: string | null): void {
  const event: TaskGraphEvent = { id: randomUUID(), graphId, nodeKey, type, detail, at: new Date().toISOString() };
  putRow(root, "INSERT INTO graph_events (id, graph_id, data) VALUES (?, ?, ?)", [event.id, graphId, JSON.stringify(event)]);
}

export function getGraph(root: string, id: string): TaskGraph | null {
  return readRows<TaskGraph>(root, "SELECT data FROM graph_graphs WHERE id = ?", [id], assertTaskGraphRecord)[0] ?? null;
}
export function listGraphs(root: string, profile?: string): TaskGraph[] {
  const graphs = readRows<TaskGraph>(root, "SELECT data FROM graph_graphs ORDER BY rowid", [], assertTaskGraphRecord);
  return profile ? graphs.filter(g => g.profile === profile) : graphs;
}
export function listNodes(root: string, graphId: string): TaskNode[] {
  return readRows<TaskNode>(root, "SELECT data FROM graph_nodes WHERE graph_id = ? ORDER BY rowid", [graphId], assertTaskNodeRecord);
}
export function listEdges(root: string, graphId: string): TaskEdge[] {
  return readRows<TaskEdge>(root, "SELECT data FROM graph_edges WHERE graph_id = ? ORDER BY rowid", [graphId], assertTaskEdgeRecord);
}
export function listGraphEvents(root: string, graphId: string): TaskGraphEvent[] {
  if (!taskGraphStoreExists(root)) return [];
  const db = openStore(root);
  try {
    return (db.prepare("SELECT data FROM graph_events WHERE graph_id = ? ORDER BY rowid").all(graphId) as Array<{ data: string }>)
      .map(row => { try { return JSON.parse(row.data) as TaskGraphEvent; } catch { return null; } })
      .filter((e): e is TaskGraphEvent => e !== null);
  } catch (error) { recordStoreFailure(root, "read", error); throw error; } finally { db.close(); }
}

// ---------------------------------------------------------------- building

const NODE_KEY_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;

export function createGraph(root: string, input: { name: string; profile?: string }): TaskGraph {
  if (!input.name?.trim()) throw new Error("A task graph needs a name");
  const now = new Date().toISOString();
  const graph: TaskGraph = { id: randomUUID(), name: input.name.trim(), profile: input.profile?.trim() || "sam", status: "open", createdAt: now, updatedAt: now, finishedAt: null };
  putGraphRow(root, graph);
  appendEvent(root, graph.id, null, "graph-created", graph.name);
  return graph;
}

export function addNode(root: string, graphId: string, input: { key: string; kind: string; input: Record<string, unknown>; maxAttempts?: number }): TaskNode {
  const graph = getGraph(root, graphId);
  if (!graph) throw new Error("Unknown task graph: " + graphId);
  if (graph.status === "done" || graph.status === "partial" || graph.status === "failed") throw new Error("Task graph " + graph.name + " is closed (" + graph.status + "); its nodes are its record");
  const key = input.key?.trim() ?? "";
  if (!NODE_KEY_PATTERN.test(key)) throw new Error("Task node needs a simple key (lowercase, dashes): " + (input.key ?? ""));
  const spec = TASK_KINDS.get(input.kind);
  if (!spec) throw new Error("Task node " + key + " has an unregistered kind \"" + String(input.kind) + "\". Kinds: " + taskKindNames().join(", "));
  if (!gradeTaskShapeStrict(spec.input, input.input)) throw new Error("Task node " + key + " input does not match the " + spec.name + " input shape (" + Object.entries(spec.input).map(([f, t]) => f + ": " + t).join(", ") + ")");
  const maxAttempts = input.maxAttempts ?? TASK_GRAPH_DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new Error("Task node " + key + " maxAttempts must be an integer from 1 to 10");
  const existing = listNodes(root, graphId);
  if (existing.some(n => n.key === key)) throw new Error("Task node keys must be unique in a graph: " + key);
  const now = new Date().toISOString();
  const node: TaskNode = {
    id: randomUUID(), graphId, key, kind: spec.name, input: { ...input.input }, output: null,
    status: "waiting", attempts: 0, maxAttempts, executorId: null, error: null,
    createdAt: now, updatedAt: now, startedAt: null, finishedAt: null,
  };
  putNodeRow(root, node);
  appendEvent(root, graphId, key, "node-added", spec.name);
  return node;
}

/** The precedence relation every edge type induces, as [before, after]
 *  node-key pairs: depends-on stores the dependent first (the source
 *  waits on the target), blocks and produces store the predecessor
 *  first. Scheduling and cycle detection read ONLY this relation, so
 *  the three spellings can never disagree about what runs first. */
export function precedencePairs(edges: TaskEdge[]): Array<[string, string]> {
  return edges.map(e => (e.type === "depends-on" ? [e.to, e.from] as [string, string] : [e.from, e.to] as [string, string]));
}
function findCycle(pairs: Array<[string, string]>): string[] | null {
  const next = new Map<string, string[]>();
  for (const [before, after] of pairs) {
    const list = next.get(before) ?? [];
    list.push(after);
    next.set(before, list);
  }
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (key: string): string[] | null => {
    state.set(key, "visiting");
    stack.push(key);
    for (const after of next.get(key) ?? []) {
      if (state.get(after) === "visiting") return [...stack.slice(stack.indexOf(after)), after];
      if (!state.has(after)) { const found = visit(after); if (found) return found; }
    }
    stack.pop();
    state.set(key, "done");
    return null;
  };
  for (const key of next.keys()) if (!state.has(key)) { const found = visit(key); if (found) return found; }
  return null;
}

export function addEdge(root: string, graphId: string, input: { from: string; to: string; type: TaskEdgeType; via?: string }): TaskEdge {
  const graph = getGraph(root, graphId);
  if (!graph) throw new Error("Unknown task graph: " + graphId);
  if (!(TASK_EDGE_TYPES as readonly string[]).includes(input.type)) throw new Error("Task graph edge type is not a known task graph edge type");
  const nodes = listNodes(root, graphId);
  const byKey = new Map(nodes.map(n => [n.key, n]));
  const from = byKey.get(input.from);
  const to = byKey.get(input.to);
  if (!from) throw new Error("Task edge names an unknown node: " + input.from);
  if (!to) throw new Error("Task edge names an unknown node: " + input.to);
  if (from.key === to.key) throw new Error("Task node " + from.key + " cannot depend on itself");
  if (input.type === "produces" && input.via !== undefined && !NODE_KEY_PATTERN.test(input.via)) throw new Error("A produces edge needs a simple via key (lowercase, dashes): " + input.via);
  const edges = listEdges(root, graphId);
  const candidate: TaskEdge = { id: randomUUID(), graphId, from: from.key, to: to.key, type: input.type, via: input.type === "produces" ? (input.via ?? from.key) : null, createdAt: new Date().toISOString() };
  const cycle = findCycle(precedencePairs([...edges, candidate]));
  if (cycle) throw new Error("Task graph edge " + candidate.from + " -" + candidate.type + "-> " + candidate.to + " would create a cycle: " + cycle.join(" -> "));
  putEdgeRow(root, candidate);
  appendEvent(root, graphId, null, "edge-added", candidate.from + " -" + candidate.type + "-> " + candidate.to);
  return candidate;
}

// ---------------------------------------------------------------- execution

/** The worker the executor runs for one node. It receives the node
 *  and the outputs of every node that had to complete before it,
 *  keyed by the producing edge's via when one is declared, else by
 *  the producing node's key. Its return value is graded against the
 *  node kind's output shape before it is stored. */
export type TaskWorker = (node: TaskNode, inputs: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface RunGraphOptions { concurrency?: number; executorId?: string }

function touchGraph(root: string, graph: TaskGraph, patch: Partial<TaskGraph>): TaskGraph {
  const next = { ...graph, ...patch, updatedAt: new Date().toISOString() };
  putGraphRow(root, next);
  return next;
}
function setNode(root: string, node: TaskNode, patch: Partial<TaskNode>): TaskNode {
  const next = { ...node, ...patch, updatedAt: new Date().toISOString() };
  putNodeRow(root, next);
  return next;
}

/** Terminal-failure cascade: every waiting node downstream of a
 *  failed or blocked node is blocked by name, transitively, in the
 *  same pass - a dependent of a dead node never waits forever. */
function cascadeBlocked(root: string, graphId: string, nodes: TaskNode[], pairs: Array<[string, string]>): TaskNode[] {
  let changed = true;
  let current = nodes;
  while (changed) {
    changed = false;
    current = current.map(node => {
      if (node.status !== "waiting") return node;
      const dead = pairs.filter(([, after]) => after === node.key)
        .map(([before]) => current.find(n => n.key === before))
        .find(d => d && (d.status === "failed" || d.status === "blocked"));
      if (!dead) return node;
      changed = true;
      const blocked = setNode(root, node, { status: "blocked", error: "Dependency " + dead.key + " did not land: " + (dead.error ?? dead.status), finishedAt: new Date().toISOString() });
      appendEvent(root, graphId, node.key, "node-blocked", dead.key);
      return blocked;
    });
  }
  return current;
}

/**
 * Run (or resume) a graph to its close. The resume sweep runs first:
 * a node still stamped with a previous executor's id was in flight
 * when that executor died, so it returns to waiting for its next
 * attempt, or fails by name when its attempts are spent. Completed
 * nodes are never re-executed - their stored output is the record.
 * The graph closes with every node done, failed, or blocked.
 */
export async function runGraph(root: string, graphId: string, worker: TaskWorker, opts: RunGraphOptions = {}): Promise<{ graph: TaskGraph; nodes: TaskNode[] }> {
  const concurrency = opts.concurrency ?? TASK_GRAPH_DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) throw new Error("Task graph concurrency must be an integer from 1 to 64");
  const executorId = opts.executorId ?? randomUUID();
  let graph = getGraph(root, graphId);
  if (!graph) throw new Error("Unknown task graph: " + graphId);
  let nodes = listNodes(root, graphId);
  if (nodes.length === 0) throw new Error("Task graph " + graph.name + " has no nodes to run");
  const edges = listEdges(root, graphId);
  const pairs = precedencePairs(edges);

  // Resume sweep: orphan fencing, the orchestration layer's missing
  // half. A running node under any other executor's stamp (or none)
  // was in flight when its executor ended.
  for (const node of nodes) {
    if (node.status !== "running") continue;
    if (node.attempts >= node.maxAttempts) {
      const failed = setNode(root, node, { status: "failed", executorId: null, error: "Executor ended mid-node and its attempts are spent (" + node.attempts + " of " + node.maxAttempts + "); the node's work was not replayed", finishedAt: new Date().toISOString() });
      appendEvent(root, graphId, node.key, "node-failed", "orphaned, attempts spent");
      nodes = nodes.map(n => (n.id === node.id ? failed : n));
    } else {
      const reset = setNode(root, node, { status: "waiting", executorId: null, startedAt: null });
      appendEvent(root, graphId, node.key, "node-orphaned", "returned to waiting for attempt " + (node.attempts + 1));
      nodes = nodes.map(n => (n.id === node.id ? reset : n));
    }
  }
  nodes = cascadeBlocked(root, graphId, nodes, pairs);
  graph = touchGraph(root, graph, { status: "running", finishedAt: null });

  const byKey = () => new Map(nodes.map(n => [n.key, n]));
  const readyNodes = (): TaskNode[] => {
    const map = byKey();
    return nodes
      .filter(n => n.status === "waiting")
      .filter(n => pairs.filter(([, after]) => after === n.key).every(([before]) => map.get(before)?.status === "done"))
      .sort((a, b) => a.key.localeCompare(b.key));
  };
  const inputsFor = (node: TaskNode): Record<string, unknown> => {
    const map = byKey();
    const inputs: Record<string, unknown> = {};
    const producedBy = new Set<string>();
    for (const edge of edges) {
      if (edge.type === "produces" && edge.to === node.key) {
        const producer = map.get(edge.from);
        if (producer?.output) { inputs[edge.via ?? edge.from] = producer.output; producedBy.add(edge.from); }
      }
    }
    for (const [before, after] of pairs) {
      if (after !== node.key || producedBy.has(before)) continue;
      const dep = map.get(before);
      if (dep?.output && !(dep.key in inputs)) inputs[dep.key] = dep.output;
    }
    return inputs;
  };

  const inflight = new Map<string, Promise<void>>();
  const launch = (node: TaskNode): void => {
    // The claim is one synchronous step - read, stamp, persist -
    // before any await, so two launches can never claim one node and
    // a crash after this line leaves a running node the next
    // executor's sweep can see, never a lost one.
    const claimed = setNode(root, node, { status: "running", attempts: node.attempts + 1, executorId, startedAt: new Date().toISOString(), error: null });
    nodes = nodes.map(n => (n.id === node.id ? claimed : n));
    appendEvent(root, graphId, node.key, "node-started", "attempt " + claimed.attempts);
    const run = (async () => {
      let failure: string | null = null;
      let output: Record<string, unknown> | null = null;
      try {
        output = await worker(claimed, inputsFor(claimed));
        const spec = TASK_KINDS.get(claimed.kind);
        if (spec && !gradeTaskShape(spec.output, output)) failure = "Worker output does not match the " + spec.name + " output shape";
      } catch (error) { failure = errorReason(error); }
      if (failure === null && output !== null) {
        const done = setNode(root, claimed, { status: "done", output, executorId: null, error: null, finishedAt: new Date().toISOString() });
        nodes = nodes.map(n => (n.id === node.id ? done : n));
        appendEvent(root, graphId, node.key, "node-done", "attempt " + claimed.attempts);
      } else if (claimed.attempts < claimed.maxAttempts) {
        const retry = setNode(root, claimed, { status: "waiting", executorId: null, startedAt: null, error: failure });
        nodes = nodes.map(n => (n.id === node.id ? retry : n));
        appendEvent(root, graphId, node.key, "node-retry", failure);
      } else {
        const failed = setNode(root, claimed, { status: "failed", executorId: null, error: (failure ?? "Worker failed").slice(0, 400), finishedAt: new Date().toISOString() });
        nodes = nodes.map(n => (n.id === node.id ? failed : n));
        appendEvent(root, graphId, node.key, "node-failed", failure);
        nodes = cascadeBlocked(root, graphId, nodes, pairs);
      }
    })();
    inflight.set(node.key, run.then(() => { inflight.delete(node.key); }));
  };

  while (true) {
    for (const node of readyNodes()) {
      if (inflight.size >= concurrency) break;
      if (!inflight.has(node.key)) launch(node);
    }
    if (inflight.size === 0) {
      // Nothing running and nothing ready: every remaining waiting
      // node is downstream of a failure the cascade already named,
      // or the graph is finished. Any waiting node left is blocked
      // defensively rather than stranded.
      const remaining = nodes.filter(n => n.status === "waiting");
      if (remaining.length) {
        nodes = cascadeBlocked(root, graphId, nodes, pairs);
        for (const node of nodes) {
          if (node.status !== "waiting") continue;
          const blocked = setNode(root, node, { status: "blocked", error: "Node never became runnable (unmet dependency)", finishedAt: new Date().toISOString() });
          appendEvent(root, graphId, node.key, "node-blocked", "never runnable");
          nodes = nodes.map(n => (n.id === node.id ? blocked : n));
        }
        continue;
      }
      break;
    }
    await Promise.race(inflight.values());
  }

  const fresh = listNodes(root, graphId);
  const doneCount = fresh.filter(n => n.status === "done").length;
  const status: TaskGraphStatus = doneCount === fresh.length ? "done" : doneCount > 0 ? "partial" : "failed";
  graph = touchGraph(root, graph, { status, finishedAt: new Date().toISOString() });
  appendEvent(root, graphId, null, "graph-closed", status);
  return { graph, nodes: fresh };
}

// ---------------------------------------------------------------- orchestration projection

/**
 * Project a planned orchestration job onto a graph: one node per
 * lane (the lane's kind is the node kind; its done-shape is the node
 * input) and one depends-on edge per dependsOn name. This is the
 * one-directional seam that lets the wave layer's plans be recorded,
 * inspected, and replayed as durable graphs; runJob's hiring and
 * verification stay the layer above and are untouched by it.
 */
export function graphFromOrchestrationJob(root: string, jobId: string): { graph: TaskGraph; nodes: TaskNode[]; edges: TaskEdge[] } {
  const job = getJob(root, jobId);
  if (!job) throw new Error("Unknown orchestration job: " + jobId);
  const lanes = listLanes(root, jobId);
  const graph = createGraph(root, { name: "job " + job.id.slice(0, 8) + ": " + job.ask.slice(0, 60), profile: job.profile });
  const nodes: TaskNode[] = [];
  for (const lane of lanes) {
    nodes.push(addNode(root, graph.id, {
      key: lane.name, kind: lane.kind as LaneKind,
      input: { goal: lane.goal, doneLooksLike: lane.doneLooksLike, notDoneLooksLike: lane.notDoneLooksLike, landsAt: lane.landsAt },
    }));
  }
  const edges: TaskEdge[] = [];
  for (const lane of lanes) {
    for (const dep of lane.dependsOn) edges.push(addEdge(root, graph.id, { from: lane.name, to: dep, type: "depends-on" }));
  }
  return { graph, nodes, edges };
}
