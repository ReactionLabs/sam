import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { getOpenLoop, openLoop, updateOpenLoop, type OpenLoop } from "./loops.js";
import {
  loopCheckChatTitle, revisitPrompt, parseRevisitReply,
  loopFailedSummary, loopClosedLedgerSummary, loopResolvedLedgerSummary,
  loopUpdatedLedgerSummary, loopOpenLedgerSummary,
  parseLoopFailedSummary, parseLoopClosedSummary, parseLoopResolvedSummary,
  parseLoopUpdatedSummary, parseLoopOpenSummary,
  revisitDueLoops,
} from "./loop-revisit.js";

// Revisit-builder shape grading (gap found 2026-12-04, hourly
// run 17:04 EST, proven in this run's research): the title
// builder threw a raw TypeError on a non-string question, the
// prompt builder threw raw on a non-string answer and silently
// folded a non-string question or watchFor into the prompt text
// ("Question: 42"), the reply parser threw raw on a non-string
// prior answer on its P3 fallback path - and all five
// loop*LedgerSummary writers sliced the question, so a
// misshapen question threw raw inside the very line that was
// supposed to record the failure: zero loop-failed lines, the
// good loop behind it never checked, the loops stage dead for
// the tick. The builders now die named, reusing recall's
// loopLine vocabulary, and the writers render a non-string
// question as the shape-only marker "(question is not a
// string)", so the failure line always lands and the stage
// never wedges on the ledgering itself.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-loop-revisit-shape-"));
}

function seedGood(root: string, chatId: string): string {
  return openLoop(root, { profile: "sam", chatId, question: "Is the stack restarted?", answer: "Not yet.", watchFor: "newest candidate advancing", dueInHours: 2 }).id;
}

/** Rewrite one stored loop's JSON through raw SQL, the shape
 *  a hand edit / migration / corrupt row leaves. */
function rewriteLoop(root: string, id: string, mutate: (loop: Record<string, unknown>) => void): void {
  const db = openDatabase(join(root, ".sam", "loops.db"));
  try {
    const row = db.prepare("SELECT data FROM open_loops WHERE id = ?").get(id) as { data: string };
    const loop = JSON.parse(row.data) as Record<string, unknown>;
    mutate(loop);
    db.prepare("UPDATE open_loops SET data = ? WHERE id = ?").run(JSON.stringify(loop), id);
  } finally { db.close(); }
}

function makeDue(root: string, id: string): void {
  updateOpenLoop(root, id, { dueAt: new Date(Date.now() - 60_000).toISOString() });
}

function makeChat(root: string): string {
  const db = new ChatStore(root);
  try { return db.create("Main chat", null).id; } finally { db.close(); }
}

const goodLoop = { question: "Is the stack restarted?", answer: "Not yet.", watchFor: "newest candidate advancing" } as OpenLoop;

test("loop-revisit-shape: the title builder dies named on a non-string question, including absent", () => {
  assert.throws(() => loopCheckChatTitle({ ...goodLoop, question: 42 } as unknown as OpenLoop), /Open loop question is not a string/);
  assert.throws(() => loopCheckChatTitle({ ...goodLoop, question: null } as unknown as OpenLoop), /Open loop question is not a string/);
  const absent = { ...goodLoop } as Record<string, unknown>;
  delete absent.question;
  assert.throws(() => loopCheckChatTitle(absent as unknown as OpenLoop), /Open loop question is not a string/);
  assert.match(loopCheckChatTitle(goodLoop), /Loop · Is the stack restarted\?/);
});

test("loop-revisit-shape: the prompt builder dies named on a non-string question, answer, or watchFor", () => {
  assert.throws(() => revisitPrompt({ ...goodLoop, question: 42 } as unknown as OpenLoop), /Open loop question is not a string/);
  assert.throws(() => revisitPrompt({ ...goodLoop, answer: 42 } as unknown as OpenLoop), /Open loop answer is not a string/);
  assert.throws(() => revisitPrompt({ ...goodLoop, watchFor: 42 } as unknown as OpenLoop), /Open loop watchFor is not a string/);
  const absentAnswer = { ...goodLoop } as Record<string, unknown>;
  delete absentAnswer.answer;
  assert.throws(() => revisitPrompt(absentAnswer as unknown as OpenLoop), /Open loop answer is not a string/);
  const absentWatch = { ...goodLoop } as Record<string, unknown>;
  delete absentWatch.watchFor;
  assert.throws(() => revisitPrompt(absentWatch as unknown as OpenLoop), /Open loop watchFor is not a string/);
  const prompt = revisitPrompt(goodLoop);
  assert.match(prompt, /Question: Is the stack restarted\?/);
  assert.ok(!prompt.includes("42"), "no folded value reaches the model");
});

test("loop-revisit-shape: the reply parser dies named on a non-string prior answer only where it keys on it", () => {
  assert.deepEqual(parseRevisitReply("UNCHANGED", 42 as unknown as string), { verdict: "unchanged", text: "" }, "a marker reply never touches the prior answer");
  assert.throws(() => parseRevisitReply("It restarted.", 42 as unknown as string), /Open loop answer is not a string/);
  assert.throws(() => parseRevisitReply("It restarted.", null as unknown as string), /Open loop answer is not a string/);
  assert.equal(parseRevisitReply("The stack is still frozen.", "The stack is still frozen.").verdict, "unchanged", "the P3 fallback still works on strings");
  assert.equal(parseRevisitReply("The stack moved.", "The stack is still frozen.").verdict, "changed");
});

test("loop-revisit-shape: the ledger writers render a non-string question as the shape marker, and the lines still parse", () => {
  const failed = loopFailedSummary(42 as unknown as string, new Error("Open loop question is not a string"));
  assert.match(failed, /\(question is not a string\) - Open loop question is not a string/);
  assert.ok(parseLoopFailedSummary(failed), "the marker line still counts as failed");
  const closed = loopClosedLedgerSummary("chat-gone", 42 as unknown as string);
  assert.match(closed, /\(question is not a string\)/);
  assert.deepEqual(parseLoopClosedSummary(closed), { reason: "chat-gone" });
  const resolved = loopResolvedLedgerSummary(42 as unknown as string, "It restarted.");
  assert.match(resolved, /\(question is not a string\) - It restarted\./);
  assert.ok(parseLoopResolvedSummary(resolved));
  const updated = loopUpdatedLedgerSummary(true, 42 as unknown as string, "It moved.");
  assert.match(updated, /\(question is not a string\) - It moved\./);
  assert.deepEqual(parseLoopUpdatedSummary(updated), { posted: true });
  const opened = loopOpenLedgerSummary(42 as unknown as string);
  assert.match(opened, /Opened loop: \(question is not a string\)/);
  assert.ok(parseLoopOpenSummary(opened));
  // Controls: a string question renders byte-identically to before.
  assert.equal(loopFailedSummary("Is the stack restarted?", new Error("model down")), "Open loop re-check failed, will look again later: Is the stack restarted? - model down");
  assert.equal(loopOpenLedgerSummary("Is the stack restarted?"), "Opened loop: Is the stack restarted?");
});

test("loop-revisit-shape: a bad question fails only its own loop, names the cause, and the good loop still revisits", async () => {
  const root = scratch();
  try {
    const chatId = makeChat(root);
    const bad = seedGood(root, chatId);
    const good = openLoop(root, { profile: "sam", chatId, question: "Did the key land?", answer: "Not yet.", watchFor: "the vault write", dueInHours: 2 }).id;
    makeDue(root, bad); makeDue(root, good);
    rewriteLoop(root, bad, l => { l.question = 42; });
    let calls = 0;
    const r = await revisitDueLoops(root, { runTurn: async () => { calls++; return "UNCHANGED"; } });
    assert.deepEqual(r.checked.sort(), [bad, good].sort());
    assert.deepEqual(r.failed, [bad], "only the corrupt loop fails");
    assert.equal(calls, 1, "the good loop was still re-checked");
    assert.equal(getOpenLoop(root, good)?.checks, 1, "the good loop rescheduled");
    const failed = readActivity(root, 50).filter(a => a.kind === "loop-failed");
    assert.equal(failed.length, 1);
    assert.match(failed[0]!.summary, /\(question is not a string\) - Open loop question is not a string/, "the named death lands in the line");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-revisit-shape: a bad watchFor fails named and no prompt reaches the model", async () => {
  const root = scratch();
  try {
    const chatId = makeChat(root);
    const bad = seedGood(root, chatId);
    makeDue(root, bad);
    rewriteLoop(root, bad, l => { l.watchFor = 42; });
    let calls = 0;
    const r = await revisitDueLoops(root, { runTurn: async () => { calls++; return "UNCHANGED"; } });
    assert.deepEqual(r.failed, [bad]);
    assert.equal(calls, 0, "the folded prompt never reached a turn");
    assert.ok(readActivity(root, 50).some(a => a.kind === "loop-failed" && a.summary.includes("Open loop watchFor is not a string")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-revisit-shape: a bad answer fails named instead of carrying a raw TypeError", async () => {
  const root = scratch();
  try {
    const chatId = makeChat(root);
    const bad = seedGood(root, chatId);
    makeDue(root, bad);
    rewriteLoop(root, bad, l => { l.answer = 42; });
    const r = await revisitDueLoops(root, { runTurn: async () => "UNCHANGED" });
    assert.deepEqual(r.failed, [bad]);
    const failed = readActivity(root, 50).filter(a => a.kind === "loop-failed");
    assert.equal(failed.length, 1);
    assert.ok(failed[0]!.summary.includes("Open loop answer is not a string"), "the line names the shape, not the raw TypeError");
    assert.ok(!failed[0]!.summary.includes("trim is not a function"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-revisit-shape: a bad question on the vanished-chat fence still closes and ledgers", async () => {
  const root = scratch();
  try {
    const bad = openLoop(root, { profile: "sam", chatId: "00000000-0000-0000-0000-000000000000", question: "Is the stack restarted?", answer: "Not yet.", watchFor: "newest candidate advancing", dueInHours: 2 }).id;
    makeDue(root, bad);
    rewriteLoop(root, bad, l => { l.question = 42; });
    const r = await revisitDueLoops(root, { runTurn: async () => "UNCHANGED" });
    assert.deepEqual(r.checked, [bad]);
    assert.deepEqual(r.failed, [], "no failure: the close itself is the outcome");
    assert.equal(getOpenLoop(root, bad)?.status, "closed");
    const closed = readActivity(root, 50).filter(a => a.kind === "loop-closed");
    assert.equal(closed.length, 1);
    assert.match(closed[0]!.summary, /its chat no longer exists\): \(question is not a string\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
