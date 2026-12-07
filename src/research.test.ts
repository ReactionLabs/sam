import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import {
  addResearchSources, advanceResearchRun, composeFindings, createResearchRun,
  findResearchRun, getResearchRun, listResearchRuns, researchRunBlocker,
  stripUnregisteredCitations, NO_SOURCES_REASON,
  type ResearchDeps, type ResearchGatheredItem,
} from "./research.js";

function freshRoot(): string { return mkdtempSync(join(tmpdir(), "research-")); }

function stubDeps(subQuestions: string[], gather: (sub: string) => ResearchGatheredItem[]): ResearchDeps {
  return { decompose: async () => subQuestions, gather: async (sub) => gather(sub) };
}

const FRANCE: ResearchGatheredItem = { title: "France profile", url: "https://example.test/france", text: "Paris is the capital and largest city of France.", channel: "web" };

test("a run record is created open, with the question and scope recorded", () => {
  const root = freshRoot();
  const run = createResearchRun(root, { question: "  What is X?  ", scope: "primary sources only" });
  assert.equal(run.status, "open");
  assert.equal(run.question, "What is X?");
  assert.equal(run.scope, "primary sources only");
  assert.equal(run.profile, "sam");
  assert.deepEqual(run.subQuestions, []);
  assert.deepEqual(run.sources, []);
  assert.equal(run.artifactId, null);
  assert.throws(() => createResearchRun(root, { question: "   " }), /needs a question/);
  const read = getResearchRun(root, run.id);
  assert.equal(read?.id, run.id);
  assert.equal(listResearchRuns(root).length, 1);
  assert.deepEqual(listResearchRuns(root, "other"), []);
});

test("stored records are graded at read: a misshapen status dies named, shape only", () => {
  const root = freshRoot();
  const run = createResearchRun(root, { question: "What is X?" });
  const db = openDatabase(join(root, ".sam", "research.db"));
  try {
    const row = db.prepare("SELECT data FROM research_runs WHERE id = ?").get(run.id) as { data: string };
    const parsed = JSON.parse(row.data) as Record<string, unknown>;
    parsed.status = "sideways";
    db.prepare("UPDATE research_runs SET data = ? WHERE id = ?").run(JSON.stringify(parsed), run.id);
  } finally { db.close(); }
  assert.throws(() => getResearchRun(root, run.id), /Research run status is not a known research run status/);
});

test("a failed run without a named reason is a misshapen record", () => {
  const root = freshRoot();
  const run = createResearchRun(root, { question: "What is X?" });
  const db = openDatabase(join(root, ".sam", "research.db"));
  try {
    const row = db.prepare("SELECT data FROM research_runs WHERE id = ?").get(run.id) as { data: string };
    const parsed = JSON.parse(row.data) as Record<string, unknown>;
    parsed.status = "failed";
    parsed.failureReason = null;
    db.prepare("UPDATE research_runs SET data = ? WHERE id = ?").run(JSON.stringify(parsed), run.id);
  } finally { db.close(); }
  assert.throws(() => getResearchRun(root, run.id), /Research run failure reason is not a valid research failure reason/);
});

test("the citation registry numbers once per run and dedupes by URL", () => {
  const root = freshRoot();
  const run = createResearchRun(root, { question: "What is X?" });
  const first = addResearchSources(root, run.id, "sub one", [FRANCE]);
  assert.equal(first.length, 1);
  assert.equal(first[0]?.n, 1);
  // The same URL gathered for another sub-question keeps number 1
  // and is not re-registered under the second sub-question.
  const again = addResearchSources(root, run.id, "sub two", [FRANCE]);
  assert.equal(again.length, 0);
  const second = addResearchSources(root, run.id, "sub two", [{ title: "Other", url: "https://example.test/other", text: "Something else.", channel: "web" }]);
  assert.equal(second[0]?.n, 2);
  const read = getResearchRun(root, run.id);
  assert.equal(read?.sources.length, 2);
});

test("composeFindings cites sourced claims and marks unsourced ones as reasoning", () => {
  const root = freshRoot();
  const run = createResearchRun(root, { question: "Two-part question?" });
  const withSubs = { ...run, subQuestions: ["What is the capital of France?", "What is the population of Atlantis?"] };
  addResearchSources(root, run.id, "What is the capital of France?", [FRANCE]);
  const fresh = getResearchRun(root, run.id);
  assert.ok(fresh);
  const composed = composeFindings({ ...fresh, subQuestions: withSubs.subQuestions });
  assert.equal(composed.sourcedClaims, 1);
  assert.equal(composed.reasoningClaims, 1);
  assert.deepEqual(composed.rejected, []);
  assert.ok(composed.markdown.includes("- Paris is the capital and largest city of France. [1]"));
  assert.ok(composed.markdown.includes("## Sam's own reasoning"));
  assert.ok(composed.markdown.includes("_Sam's own reasoning (no source):_"));
  assert.ok(composed.markdown.includes("[1] France profile - https://example.test/france"));
});

test("bracketed numbers inside gathered text never reach the draft as citations", () => {
  const root = freshRoot();
  const run = createResearchRun(root, { question: "What is the capital of France?" });
  addResearchSources(root, run.id, "What is the capital of France?", [
    { title: "France profile", url: "https://example.test/france", text: "The capital is Paris [99]. Reports cite [7] studies.", channel: "web" },
  ]);
  const fresh = getResearchRun(root, run.id);
  assert.ok(fresh);
  const composed = composeFindings({ ...fresh, subQuestions: ["What is the capital of France?"] });
  assert.ok(!composed.markdown.includes("[99]"));
  assert.ok(!composed.markdown.includes("[7]"));
  assert.ok(composed.markdown.includes("The capital is Paris. Reports cite studies. [1]"));
});

test("stripUnregisteredCitations strips fabricated numbers and keeps registered ones", () => {
  const { text, rejected } = stripUnregisteredCitations("Fact one [1]. Invented [7]. Index [0] and year [2024] stay.", new Set([1]));
  assert.deepEqual(rejected, [7]);
  assert.ok(text.includes("Fact one [1]."));
  assert.ok(!text.includes("[7]"));
  assert.ok(text.includes("[0]"));
  assert.ok(text.includes("[2024]"));
});

test("a full stubbed run closes done with a versioned findings artifact", async () => {
  const root = freshRoot();
  const deps = stubDeps(["What is the capital of France?"], () => [FRANCE]);
  const created = createResearchRun(root, { question: "What is the capital of France?" });
  const run = await advanceResearchRun(root, created.id, deps);
  assert.equal(run.status, "done");
  assert.deepEqual(run.subQuestions, ["What is the capital of France?"]);
  assert.equal(run.sources.length, 1);
  assert.ok(run.artifactId);
  assert.ok(run.graphId);
  assert.ok(run.finishedAt);
  // Advancing a terminal run is a no-op read of the record.
  const again = await advanceResearchRun(root, created.id, deps);
  assert.equal(again.status, "done");
  assert.equal(again.artifactId, run.artifactId);
});

test("a run that gathers zero sources closes failed by name, with the gap in the artifact", async () => {
  const root = freshRoot();
  const deps = stubDeps(["What is the capital of France?"], () => []);
  const created = createResearchRun(root, { question: "What is the capital of France?" });
  const run = await advanceResearchRun(root, created.id, deps);
  assert.equal(run.status, "failed");
  assert.equal(run.failureReason, NO_SOURCES_REASON);
  assert.ok(run.artifactId, "the gap is reported in an artifact even when the run fails");
});

test("a gather that keeps throwing fails the run by name, never silently", async () => {
  const root = freshRoot();
  const deps: ResearchDeps = {
    decompose: async () => ["What is the capital of France?"],
    gather: async () => { throw new Error("channel exploded"); },
  };
  const created = createResearchRun(root, { question: "What is the capital of France?" });
  const run = await advanceResearchRun(root, created.id, deps);
  assert.equal(run.status, "failed");
  assert.ok(run.failureReason?.includes("gather-1"), run.failureReason ?? "");
  assert.ok(run.failureReason?.includes("channel exploded"), run.failureReason ?? "");
});

test("decomposition with nothing usable falls back to the question itself, recorded", async () => {
  const root = freshRoot();
  const deps: ResearchDeps = { decompose: async () => ["", "  "], gather: async () => [FRANCE] };
  const created = createResearchRun(root, { question: "What is the capital of France?" });
  const run = await advanceResearchRun(root, created.id, deps);
  assert.equal(run.status, "done");
  assert.deepEqual(run.subQuestions, ["What is the capital of France?"]);
});

test("the show door's refusal names the registry without owner content, with a fold correction", () => {
  const root = freshRoot();
  const run = createResearchRun(root, { question: "A secret question?" });
  const blocker = researchRunBlocker(listResearchRuns(root), "nosuchrun");
  assert.ok(blocker?.includes("Unknown research run \"nosuchrun\""));
  assert.ok(blocker?.includes(run.id));
  assert.ok(!blocker?.includes("secret question"));
  assert.equal(researchRunBlocker(listResearchRuns(root), run.id), null);
  const folded = run.id.toUpperCase().replace(/-/g, " ");
  assert.ok(researchRunBlocker(listResearchRuns(root), folded)?.includes("Did you mean \"" + run.id + "\"?"));
  assert.throws(() => findResearchRun(root, "nosuchrun"), /Unknown research run/);
  assert.equal(findResearchRun(root, run.id).id, run.id);
});
