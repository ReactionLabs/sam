// The task graph measurement bench (#108): the same representative
// graphs at concurrency 1, 5, and 20 lanes with stub workers,
// reporting wall-clock, completion correctness (every node done,
// every worker invoked exactly once per attempt), the maximum
// concurrency actually observed, and what SQLite does under the
// load - including a cross-process hammer phase, because the graph
// store opens a connection per transition (the codebase's store
// idiom) and WAL + busy_timeout is a claim that should be measured,
// not repeated. Run: npm run build && node dist/task-graph-bench.js
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";
import { addEdge, addNode, createGraph, listGraphEvents, registerTaskKind, runGraph, type TaskWorker } from "./task-graph.js";
import { openDatabase } from "./sqlite.js";

registerTaskKind({ name: "bench", input: { label: "string" }, output: { result: "string" } });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

interface BenchResult {
  shape: string; concurrency: number; nodes: number; wallMs: number;
  workerCalls: number; maxConcurrent: number; events: number; status: string; lockErrors: number;
}

function buildWide(root: string, count: number): string {
  const graph = createGraph(root, { name: "bench wide" });
  for (let i = 0; i < count; i++) addNode(root, graph.id, { key: "n" + String(i).padStart(3, "0"), kind: "bench", input: { label: "n" + i } });
  return graph.id;
}
function buildMesh(root: string, layers: number, width: number): string {
  const graph = createGraph(root, { name: "bench mesh" });
  const key = (l: number, i: number) => "l" + l + "n" + String(i).padStart(2, "0");
  for (let l = 0; l < layers; l++) for (let i = 0; i < width; i++) addNode(root, graph.id, { key: key(l, i), kind: "bench", input: { label: key(l, i) } });
  for (let l = 1; l < layers; l++) for (let i = 0; i < width; i++) for (let j = 0; j < width; j++)
    addEdge(root, graph.id, { from: key(l, i), to: key(l - 1, j), type: "depends-on" });
  return graph.id;
}

async function runOnce(shape: string, graphId: string, root: string, concurrency: number, workMs: number): Promise<BenchResult> {
  let calls = 0;
  let active = 0;
  let maxConcurrent = 0;
  let lockErrors = 0;
  const worker: TaskWorker = async n => {
    calls += 1;
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    await sleep(workMs);
    active -= 1;
    return { result: "ok-" + n.key };
  };
  const started = performance.now();
  let status = "error";
  try {
    const { graph, nodes } = await runGraph(root, graphId, worker, { concurrency });
    status = graph.status + " (" + nodes.filter(n => n.status === "done").length + "/" + nodes.length + " done)";
  } catch (error) {
    if (error instanceof Error && /database is locked|SQLITE_BUSY/i.test(error.message)) lockErrors += 1;
    status = "threw: " + (error instanceof Error ? error.message.slice(0, 80) : String(error));
  }
  const wallMs = performance.now() - started;
  const events = listGraphEvents(root, graphId).length;
  const nodeCount = shape === "wide" ? 60 : 60;
  return { shape, concurrency, nodes: nodeCount, wallMs, workerCalls: calls, maxConcurrent, events, status, lockErrors };
}

/** A second process writing the same database file in a tight loop
 *  while the graph runs: the cross-process contention the WAL +
 *  busy_timeout door exists for. The hammer writes its own scratch
 *  table and reports its locked-error count on exit. */
function startHammer(dbPath: string): ChildProcess {
  // The hammer opens the file through the codebase's own door
  // (dist/sqlite.js, the compiled openDatabase): it contends under
  // exactly the WAL + busy_timeout contract every SAM store uses,
  // and no second open path enters the source tree.
  const sqliteUrl = pathToFileURL(join(import.meta.dirname, "sqlite.js")).href;
  const script = `
    (async () => {
    const { openDatabase } = await import(${JSON.stringify(sqliteUrl)});
    const db = openDatabase(${JSON.stringify(dbPath)});
    db.exec("CREATE TABLE IF NOT EXISTS bench_hammer (id INTEGER PRIMARY KEY, at TEXT)");
    const ins = db.prepare("INSERT INTO bench_hammer (at) VALUES (?)");
    let errors = 0, writes = 0;
    process.on("SIGTERM", () => { console.log(JSON.stringify({ writes, errors })); process.exit(0); });
    const end = Date.now() + 30000;
    // Batched through setImmediate: a purely synchronous loop would
    // starve the very signal handler that reports these counts.
    const batch = () => {
      const sliceEnd = Math.min(end, Date.now() + 25);
      while (Date.now() < sliceEnd) {
        try { ins.run(new Date().toISOString()); writes += 1; }
        catch (e) { if (/locked|busy/i.test(String(e && e.message))) errors += 1; else throw e; }
      }
      if (Date.now() < end) setImmediate(batch);
      else console.log(JSON.stringify({ writes, errors }));
    };
    batch();
    })().catch(e => { console.error(String(e)); process.exit(1); });
  `;
  return spawn(process.execPath, ["-e", script], { cwd: join(import.meta.dirname, ".."), stdio: ["ignore", "pipe", "pipe"] });
}

async function main(): Promise<void> {
  const rows: BenchResult[] = [];
  for (const concurrency of [1, 5, 20]) {
    const wideRoot = mkdtempSync(join(tmpdir(), "tgraph-bench-wide-"));
    rows.push(await runOnce("wide (60 independent)", buildWide(wideRoot, 60), wideRoot, concurrency, 2));
    const meshRoot = mkdtempSync(join(tmpdir(), "tgraph-bench-mesh-"));
    rows.push(await runOnce("mesh (6 layers x 10, full bipartite deps)", buildMesh(meshRoot, 6, 10), meshRoot, concurrency, 2));
  }
  // Cross-process contention: the wide graph at 20 lanes while a
  // hammer process writes the same file.
  const hammerRoot = mkdtempSync(join(tmpdir(), "tgraph-bench-hammer-"));
  const graphId = buildWide(hammerRoot, 60);
  const dbPath = join(hammerRoot, ".sam", "task-graph.db");
  const seed = openDatabase(dbPath);
  seed.exec("CREATE TABLE IF NOT EXISTS bench_hammer (id INTEGER PRIMARY KEY, at TEXT)");
  seed.close();
  const hammer = startHammer(dbPath);
  let hammerOut = "";
  hammer.stdout?.on("data", d => { hammerOut += String(d); });
  const hammered = await runOnce("wide + cross-process hammer", graphId, hammerRoot, 20, 2);
  hammer.kill("SIGTERM");
  await new Promise(r => setTimeout(r, 300));
  rows.push(hammered);

  console.log("shape | concurrency | wall ms | worker calls | max concurrent | events | lock errors | status");
  for (const r of rows) {
    console.log([r.shape, r.concurrency, r.wallMs.toFixed(0), r.workerCalls, r.maxConcurrent, r.events, r.lockErrors, r.status].join(" | "));
  }
  if (hammerOut.trim()) console.log("hammer process reported: " + hammerOut.trim());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
