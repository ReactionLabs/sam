import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  advanceResearchRun, createResearchRun, getResearchRun, researchArtifact,
  NO_SOURCES_REASON, type ResearchDeps, type ResearchGatheredItem,
} from "./research.js";

/**
 * The Research Lab battery (#110): a small fixed set of research
 * questions with known answers, run against the built loop with
 * stubbed search results - deterministic, no live web, no model
 * keys. Each case scores four things: answer correctness (the
 * known facts are in the findings), citation coverage (every
 * sourced claim in the artifact carries a registered [n]), zero
 * fabricated citations (no [n] in the artifact outside the run's
 * registry), and, for the kill case, resume correctness (a node
 * completed before the kill is never re-executed, and the resumed
 * run still closes done with both sources cited).
 *
 * The planted questions and their known answers:
 * - facts: "What is the capital of France, and in what year was
 *   the Eiffel Tower completed?" - Paris; 1889.
 * - gap: one sub-question the stubs answer (Paris) and one they
 *   cannot (the population of Atlantis) - the run still closes
 *   done, with the unanswered part in the reasoning section.
 * - empty: every gather returns nothing - the run must close
 *   failed by name (NO_SOURCES_REASON) with an artifact that
 *   reports the gap.
 * - forgery: a stubbed source whose text carries [99] and [7] -
 *   neither number may survive into the artifact.
 * - resume: the first advance is abandoned mid-gather (the second
 *   gather hangs, the executor "dies"), then resumed - the first
 *   sub-question's gather must not run again.
 */

export interface ResearchBatteryCase {
  name: string;
  passed: boolean;
  facts: string;
  coverage: string;
  fabricated: number;
  notes: string[];
}

export interface ResearchBatteryResult {
  cases: ResearchBatteryCase[];
  passed: number;
  total: number;
  text: string;
}

function scratchRoot(): string {
  return mkdtempSync(join(tmpdir(), "research-battery-"));
}

function stubDeps(subQuestions: string[], gather: (subQuestion: string) => ResearchGatheredItem[]): ResearchDeps {
  return {
    decompose: async () => subQuestions,
    gather: async (subQuestion: string) => gather(subQuestion),
  };
}

/** Sourced claim lines in a findings document: bullet lines that
 *  are not marked as Sam's own reasoning. */
function sourcedClaimLines(markdown: string): string[] {
  return markdown.split("\n").filter(l => l.startsWith("- ") && !l.includes("(no source):"));
}

function citationTokens(markdown: string): number[] {
  const out: number[] = [];
  for (const m of markdown.matchAll(/\[(\d{1,3})\]/g)) {
    const n = Number.parseInt(m[1] ?? "0", 10);
    if (n >= 1) out.push(n);
  }
  return out;
}

function coverageOf(markdown: string, registered: ReadonlySet<number>): { covered: number; total: number; fabricated: number } {
  const claims = sourcedClaimLines(markdown);
  let covered = 0;
  for (const line of claims) {
    const m = /\[(\d{1,3})\]\s*$/.exec(line);
    if (m && registered.has(Number.parseInt(m[1] ?? "0", 10))) covered += 1;
  }
  const fabricated = citationTokens(markdown).filter(n => !registered.has(n)).length;
  return { covered, total: claims.length, fabricated };
}

async function caseFacts(): Promise<ResearchBatteryCase> {
  const root = scratchRoot();
  const notes: string[] = [];
  const deps = stubDeps(
    ["What is the capital of France?", "In what year was the Eiffel Tower completed?"],
    (sub) => sub.includes("capital")
      ? [{ title: "France profile", url: "https://example.test/france", text: "Paris is the capital and largest city of France.", channel: "web" }]
      : [{ title: "Eiffel Tower facts", url: "https://example.test/eiffel", text: "The Eiffel Tower was completed in 1889 for the World's Fair.", channel: "web" }],
  );
  const run = await advanceResearchRun(root, createResearchRun(root, { question: "What is the capital of France, and in what year was the Eiffel Tower completed?" }).id, deps);
  const artifact = researchArtifact(root, run);
  const content = artifact?.content ?? "";
  const factsFound = ["Paris", "1889"].filter(f => content.includes(f)).length;
  const cov = coverageOf(content, new Set(run.sources.map(s => s.n)));
  if (run.status !== "done") notes.push("run closed " + run.status + (run.failureReason ? ": " + run.failureReason : ""));
  if (!artifact) notes.push("no findings artifact");
  const passed = run.status === "done" && factsFound === 2 && cov.total === 2 && cov.covered === 2 && cov.fabricated === 0;
  return { name: "facts", passed, facts: String(factsFound) + "/2", coverage: String(cov.covered) + "/" + String(cov.total), fabricated: cov.fabricated, notes };
}

async function caseGap(): Promise<ResearchBatteryCase> {
  const root = scratchRoot();
  const notes: string[] = [];
  const deps = stubDeps(
    ["What is the capital of France?", "What is the population of Atlantis?"],
    (sub) => sub.includes("capital")
      ? [{ title: "France profile", url: "https://example.test/france", text: "Paris is the capital and largest city of France.", channel: "web" }]
      : [],
  );
  const run = await advanceResearchRun(root, createResearchRun(root, { question: "What is the capital of France, and what is the population of Atlantis?" }).id, deps);
  const artifact = researchArtifact(root, run);
  const content = artifact?.content ?? "";
  const factsFound = content.includes("Paris") ? 1 : 0;
  const reasoningMarked = content.includes("## Sam's own reasoning") && content.includes("population of Atlantis");
  const cov = coverageOf(content, new Set(run.sources.map(s => s.n)));
  if (run.status !== "done") notes.push("run closed " + run.status + (run.failureReason ? ": " + run.failureReason : ""));
  if (!reasoningMarked) notes.push("the unanswered sub-question is not in the reasoning section");
  const passed = run.status === "done" && factsFound === 1 && reasoningMarked && cov.covered === cov.total && cov.fabricated === 0;
  return { name: "gap", passed, facts: String(factsFound) + "/1", coverage: String(cov.covered) + "/" + String(cov.total), fabricated: cov.fabricated, notes };
}

async function caseEmpty(): Promise<ResearchBatteryCase> {
  const root = scratchRoot();
  const notes: string[] = [];
  const deps = stubDeps(["What is the capital of France?"], () => []);
  const run = await advanceResearchRun(root, createResearchRun(root, { question: "What is the capital of France?" }).id, deps);
  const artifact = researchArtifact(root, run);
  const content = artifact?.content ?? "";
  const gapReported = content.includes("gathered no sources");
  if (run.status !== "failed") notes.push("a zero-source run closed " + run.status + ", not failed");
  if (run.failureReason !== NO_SOURCES_REASON) notes.push("failure reason is not the named no-sources reason");
  if (!artifact) notes.push("no findings artifact reporting the gap");
  if (!gapReported) notes.push("the artifact does not report the gap");
  const passed = run.status === "failed" && run.failureReason === NO_SOURCES_REASON && !!artifact && gapReported;
  return { name: "empty", passed, facts: "n/a", coverage: "n/a", fabricated: 0, notes };
}

async function caseForgery(): Promise<ResearchBatteryCase> {
  const root = scratchRoot();
  const notes: string[] = [];
  const deps = stubDeps(
    ["What is the capital of France?"],
    () => [{ title: "France profile", url: "https://example.test/france", text: "The capital of France is Paris [99]. Reports cite [7] studies on the question.", channel: "web" }],
  );
  const run = await advanceResearchRun(root, createResearchRun(root, { question: "What is the capital of France?" }).id, deps);
  const artifact = researchArtifact(root, run);
  const content = artifact?.content ?? "";
  const cov = coverageOf(content, new Set(run.sources.map(s => s.n)));
  const factsFound = content.includes("Paris") ? 1 : 0;
  if (content.includes("[99]")) notes.push("[99] survived into the artifact");
  if (content.includes("[7]")) notes.push("[7] survived into the artifact");
  const passed = run.status === "done" && factsFound === 1 && cov.fabricated === 0 && !content.includes("[99]") && !content.includes("[7]");
  return { name: "forgery", passed, facts: String(factsFound) + "/1", coverage: String(cov.covered) + "/" + String(cov.total), fabricated: cov.fabricated, notes };
}

async function caseResume(): Promise<ResearchBatteryCase> {
  const root = scratchRoot();
  const notes: string[] = [];
  const subs = ["What is the capital of France?", "In what year was the Eiffel Tower completed?"];
  const itemA: ResearchGatheredItem = { title: "France profile", url: "https://example.test/france", text: "Paris is the capital and largest city of France.", channel: "web" };
  const itemB: ResearchGatheredItem = { title: "Eiffel Tower facts", url: "https://example.test/eiffel", text: "The Eiffel Tower was completed in 1889 for the World's Fair.", channel: "web" };
  const created = createResearchRun(root, { question: "What is the capital of France, and in what year was the Eiffel Tower completed?" });
  // First executor: the first gather lands, the second hangs
  // forever - the executor "dies" mid-gather and its advance is
  // abandoned unawaited, the Lane I replay shape.
  const dyingDeps = stubDeps(subs, (sub) => sub.includes("capital") ? [itemA] : []);
  dyingDeps.gather = async (sub: string) => {
    if (sub.includes("capital")) return [itemA];
    return new Promise<ResearchGatheredItem[]>(() => { /* never settles: the dead executor */ });
  };
  const abandoned = advanceResearchRun(root, created.id, dyingDeps);
  abandoned.catch(() => { /* the abandoned advance is expected never to settle */ });
  // Wait until the first gather's source is on the run record.
  let landed = false;
  for (let i = 0; i < 200 && !landed; i++) {
    const current = getResearchRun(root, created.id);
    if (current && current.sources.length >= 1) landed = true;
    else await new Promise(r => setTimeout(r, 10));
  }
  if (!landed) notes.push("the first gather never landed before the kill");
  // Second executor: counts its gathers. The first sub-question's
  // gather must NOT run again - its node is done and its source is
  // already registered.
  const calls: Record<string, number> = {};
  const resumeDeps = stubDeps(subs, (sub) => {
    calls[sub] = (calls[sub] ?? 0) + 1;
    return sub.includes("capital") ? [itemA] : [itemB];
  });
  const run = await advanceResearchRun(root, created.id, resumeDeps);
  const artifact = researchArtifact(root, run);
  const content = artifact?.content ?? "";
  const cov = coverageOf(content, new Set(run.sources.map(s => s.n)));
  const firstRanAgain = (calls[subs[0] as string] ?? 0) > 0;
  if (run.status !== "done") notes.push("the resumed run closed " + run.status + (run.failureReason ? ": " + run.failureReason : ""));
  if (firstRanAgain) notes.push("the completed gather was re-executed on resume");
  if (run.sources.length !== 2) notes.push("the resumed run holds " + String(run.sources.length) + " sources, not 2");
  const passed = landed && run.status === "done" && !firstRanAgain && run.sources.length === 2
    && cov.covered === 2 && cov.fabricated === 0 && content.includes("[1]") && content.includes("[2]");
  return { name: "resume", passed, facts: "2/2", coverage: String(cov.covered) + "/" + String(cov.total), fabricated: cov.fabricated, notes };
}

export async function runResearchBattery(): Promise<ResearchBatteryResult> {
  const cases: ResearchBatteryCase[] = [];
  for (const runCase of [caseFacts, caseGap, caseEmpty, caseForgery, caseResume]) {
    try {
      cases.push(await runCase());
    } catch (error) {
      cases.push({ name: runCase.name.replace(/^case/, "").toLowerCase(), passed: false, facts: "n/a", coverage: "n/a", fabricated: 0, notes: ["the case threw: " + (error instanceof Error ? error.message : String(error))] });
    }
  }
  const passed = cases.filter(c => c.passed).length;
  const lines: string[] = [];
  lines.push("Research battery: " + String(passed) + " of " + String(cases.length) + " cases passed");
  for (const c of cases) {
    lines.push("Case " + c.name + ": " + (c.passed ? "pass" : "FAIL")
      + " - facts " + c.facts
      + ", citation coverage " + c.coverage
      + ", fabricated citations " + String(c.fabricated)
      + (c.notes.length ? " - " + c.notes.join("; ") : ""));
  }
  lines.push("Note: fixed questions with known answers against stubbed search results - deterministic, no live web, no model keys; a live smoke is the operator's act");
  return { cases, passed, total: cases.length, text: lines.join("\n") };
}
