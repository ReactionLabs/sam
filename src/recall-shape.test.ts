import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { MemoryStore } from "./memory.js";
import { buildRecallBlock, parseRecallFailedSummary } from "./recall.js";
import { openLoop } from "./loops.js";

// Recall shape grading (gap found 2026-12-04, hourly run
// 14:04 EST): buildRecallBlock formatted stored rows past
// its section guards - line() over record content /
// created_at, and the open-loop line over dueAt / question
// / watchFor - so one misshapen row threw a raw TypeError
// out of the whole block with no recall-failed line, and
// agent-turn swallowed it, so SAM answered with no memory
// at all dressed as an install that remembers nothing. A
// misshapen row now dies named inside its section's guard:
// one recall-failed line, only that section drops, the rest
// of the block still assembles.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-recall-shape-"));
}

function failedLines(root: string) {
  return readActivity(root, 100, { kind: "recall-failed" });
}

function seedEpisode(root: string): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  const store = new MemoryStore(join(root, ".sam", "missions.db"));
  try {
    store.add({ kind: "observation", source: "episode:sam:2026-12-04", scope: "core", content: "Episode 2026-12-04 · profile sam · 1 chat · Main chat: owner asked about the paper trading briefing." });
  } finally { store.close(); }
}

/** Rewrite one memory record's content to a blob through raw
 *  SQL, the shape a hand edit / migration / corrupt row
 *  leaves: the store read returns a Buffer, not a string. The
 *  FTS triggers are dropped first so the blob never reaches
 *  the FTS table (scratch only). */
function blobContent(root: string, id: string): void {
  const db = openDatabase(join(root, ".sam", "missions.db"));
  try {
    db.exec("DROP TRIGGER IF EXISTS memory_insert; DROP TRIGGER IF EXISTS memory_delete; DROP TRIGGER IF EXISTS memory_update;");
    db.prepare("UPDATE memory_records SET content = ? WHERE id = ?").run(Buffer.from([0x00, 0xff, 0x41]), id);
  } finally { db.close(); }
}

function blobCreatedAt(root: string, id: string): void {
  const db = openDatabase(join(root, ".sam", "missions.db"));
  try {
    db.exec("DROP TRIGGER IF EXISTS memory_insert; DROP TRIGGER IF EXISTS memory_delete; DROP TRIGGER IF EXISTS memory_update;");
    db.prepare("UPDATE memory_records SET created_at = ? WHERE id = ?").run(Buffer.from([0x00, 0xff]), id);
  } finally { db.close(); }
}

test("recall-shape: a blob-content decision drops only the decisions, one list line, the episode survives", () => {
  const root = scratch();
  try {
    seedEpisode(root);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    let id = "";
    try { id = store.add({ kind: "decision", source: "sam-saved", scope: "core", content: "The paper trading briefing format is counts first, no invented totals." }).id; }
    finally { store.close(); }
    blobContent(root, id);
    // "hi" carries no recall terms, so the semantic seam
    // never runs: this isolates the decisions-formatting
    // seam to exactly one line.
    const block = buildRecallBlock(root, { actor: "sam", message: "hi", sessionStart: true });
    assert.ok(!block.includes("counts first"), "the misshapen decision formats nowhere");
    assert.match(block, /paper trading briefing/, "the good episode still assembles");
    const lines = failedLines(root);
    assert.equal(lines.length, 1, "exactly one line for the failed section");
    assert.equal(lines[0].summary, "Recall list failed for sam: Memory record content is not a string");
    assert.deepEqual(parseRecallFailedSummary(lines[0].summary), { phase: "list", actor: "sam" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recall-shape: a numeric-question loop drops only the loop lines, one loops line, the episode survives", () => {
  const root = scratch();
  try {
    seedEpisode(root);
    const loop = openLoop(root, { profile: "sam", question: "Did the Zorblax harvest move?", watchFor: "a message naming a new harvest day", dueInHours: 24 });
    const db = openDatabase(join(root, ".sam", "loops.db"));
    try {
      const row = db.prepare("SELECT data FROM open_loops WHERE id = ?").get(loop.id) as { data: string };
      const data = JSON.parse(row.data) as Record<string, unknown>;
      data.question = 42;
      db.prepare("UPDATE open_loops SET data = ? WHERE id = ?").run(JSON.stringify(data), loop.id);
    } finally { db.close(); }
    const block = buildRecallBlock(root, { actor: "sam", message: "hi", sessionStart: true });
    assert.ok(!block.includes("Zorblax harvest"), "the misshapen loop formats nowhere");
    assert.match(block, /paper trading briefing/, "the good episode still assembles");
    const lines = failedLines(root);
    assert.equal(lines.length, 1, "exactly one line for the failed section");
    assert.equal(lines[0].summary, "Recall loops failed for sam: Open loop question is not a string");
    assert.deepEqual(parseRecallFailedSummary(lines[0].summary), { phase: "loops", actor: "sam" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recall-shape: a blob-content hit drops only the hits section, one list line beside the semantic line", () => {
  const root = scratch();
  try {
    seedEpisode(root);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    let id = "";
    try { id = store.add({ kind: "observation", source: "sam-saved", scope: "core", content: "The zorblax harvest briefing pack shipped Tuesday." }).id; }
    finally { store.close(); }
    blobContent(root, id);
    const block = buildRecallBlock(root, { actor: "sam", message: "what happened with the zorblax briefing pack?" });
    assert.ok(!block.includes("zorblax harvest briefing"), "the misshapen hit formats nowhere");
    assert.match(block, /paper trading briefing/, "the good episode still assembles");
    const lines = failedLines(root);
    // Two seams fail honestly: the semantic scan reads the
    // record's content, then the hits formatting reads it
    // again - one line per phase, never a spray.
    assert.equal(lines.length, 2, "one semantic line and one list line");
    const phases = lines.map(l => parseRecallFailedSummary(l.summary)?.phase).sort();
    assert.deepEqual(phases, ["list", "semantic"]);
    assert.ok(lines.every(l => !l.summary.includes("zorblax")), "record content never enters a failure line");
    assert.ok(lines.some(l => l.summary === "Recall list failed for sam: Memory record content is not a string"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recall-shape: a blob created_at is still caught by the decisions sort, one list line", () => {
  const root = scratch();
  try {
    seedEpisode(root);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    let id = "";
    try { id = store.add({ kind: "decision", source: "sam-saved", scope: "core", content: "The paper trading briefing format is counts first, no invented totals." }).id; }
    finally { store.close(); }
    blobCreatedAt(root, id);
    const block = buildRecallBlock(root, { actor: "sam", message: "hi", sessionStart: true });
    assert.ok(!block.includes("counts first"), "the misshapen decision formats nowhere");
    assert.match(block, /paper trading briefing/, "the good episode still assembles");
    const lines = failedLines(root);
    assert.equal(lines.length, 1, "the pre-existing sort guard still ledgers exactly once");
    assert.deepEqual(parseRecallFailedSummary(lines[0].summary)?.phase, "list");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recall-shape: healthy decision, loop, and episode assemble with no failure line", () => {
  const root = scratch();
  try {
    seedEpisode(root);
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    try { store.add({ kind: "decision", source: "sam-saved", scope: "core", content: "The paper trading briefing format is counts first, no invented totals." }); }
    finally { store.close(); }
    openLoop(root, { profile: "sam", question: "Did the Zorblax harvest move?", watchFor: "a message naming a new harvest day", dueInHours: 24 });
    const block = buildRecallBlock(root, { actor: "sam", message: "hi", sessionStart: true });
    assert.match(block, /counts first/);
    assert.match(block, /Zorblax harvest/);
    assert.match(block, /paper trading briefing/);
    assert.equal(failedLines(root).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
