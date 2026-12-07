// The generated engineering scorecard (initiative direction 7,
// Dip's approval 2026-12-06): a living, evidence-based scorecard
// that reflects the ACTUAL active codebase, replacing reliance on
// the hand-written standings in docs/SCOREBOARD.md (dated
// 2026-11-14, a month and ~590 commits stale when this landed).
//
// The honesty contract, enforced in code:
// - Every number in the rendered document is either MEASURED by
//   this generator from the repository in front of it (git facts,
//   package facts, source inventory, a folded-in suite summary),
//   CARRIED from a named earlier measurement with its date and
//   method printed beside it, or HUMAN-RATED with the rater and
//   the rating date printed beside it. Nothing is silently
//   presented as measured.
// - Human ratings live in docs/scorecard-ratings.json, a reviewed
//   input file, never in code: a rating without a rater, a date,
//   and a one-line basis refuses to load, so a future edit cannot
//   quietly drop the provenance.
// - The suite result is folded in from a captured `node --test`
//   summary (TAP or spec reporter), never invented: with no suite
//   input the document says the suite was not measured in this
//   run, in so many words.
// - Rendering is deterministic: the same facts and the same
//   inputs render byte-identical markdown. The only run-varying
//   line is the generated-at stamp, named as such in the header.
//
// This module is read-only against the repository it measures: it
// runs git plumbing in read mode and reads files; it writes
// nothing. The CLI verb writes only the file its --out names.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface SuiteResult {
  total: number;
  pass: number;
  fail: number;
  /** Where the summary came from, printed in the document. */
  source: string;
}

export interface HumanRating {
  axis: string;
  rating: number;
  ratedBy: string;
  date: string;
  basis: string;
}

export interface CarriedMeasure {
  label: string;
  value: string;
  measuredOn: string;
  method: string;
}

export interface ScorecardInputs {
  ratings: HumanRating[];
  carried: CarriedMeasure[];
}

export interface RepoFacts {
  headSha: string;
  branch: string;
  headCommitDate: string;
  baselineRef: string | null;
  baselineSha: string | null;
  commitsAheadOfBaseline: number | null;
  commitsBehindBaseline: number | null;
  packageName: string;
  packageVersion: string;
  runtimeDependencies: string[];
  devDependencyCount: number;
  srcModules: number;
  testFiles: number;
  staticTestCases: number;
  storeDoorModules: string[];
  scorecardSurfaces: number;
  suite: SuiteResult | null;
}

function git(repoRoot: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function gitOrNull(repoRoot: string, args: string[]): string | null {
  try {
    return git(repoRoot, args);
  } catch {
    return null;
  }
}

/** Parse a captured `node --test` summary, TAP (`# tests 4761`)
 * or spec reporter (`ℹ tests 4761`). Returns null when the text
 * carries no complete summary, so the caller renders "not
 * measured" instead of a guess. */
export function parseSuiteSummary(text: string, source: string): SuiteResult | null {
  const pick = (label: string): number | null => {
    const m = text.match(new RegExp(`^[#ℹ]\\s*${label}\\s+(\\d+)\\s*$`, "m"));
    return m ? Number(m[1]) : null;
  };
  const total = pick("tests");
  const pass = pick("pass");
  const fail = pick("fail");
  if (total === null || pass === null || fail === null) return null;
  return { total, pass, fail, source };
}

/** Load and validate the human-rated inputs. A rating missing its
 * rater, its date, or its basis is a provenance hole: refuse by
 * name rather than render a number with no owner. */
export function loadScorecardInputs(path: string): ScorecardInputs {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ScorecardInputs>;
  const ratings = raw.ratings ?? [];
  const carried = raw.carried ?? [];
  for (const r of ratings) {
    if (typeof r.axis !== "string" || r.axis.length === 0) throw new Error("Scorecard rating is missing its axis name");
    if (typeof r.rating !== "number" || r.rating < 0 || r.rating > 10) throw new Error(`Scorecard rating for ${r.axis} is not a 0-10 number`);
    if (typeof r.ratedBy !== "string" || r.ratedBy.length === 0) throw new Error(`Scorecard rating for ${r.axis} is missing its rater`);
    if (typeof r.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) throw new Error(`Scorecard rating for ${r.axis} is missing its rating date (YYYY-MM-DD)`);
    if (typeof r.basis !== "string" || r.basis.length === 0) throw new Error(`Scorecard rating for ${r.axis} is missing its one-line basis`);
  }
  for (const c of carried) {
    if (typeof c.label !== "string" || c.label.length === 0) throw new Error("Carried scorecard measure is missing its label");
    if (typeof c.value !== "string" || c.value.length === 0) throw new Error(`Carried scorecard measure ${c.label} is missing its value`);
    if (typeof c.measuredOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(c.measuredOn)) throw new Error(`Carried scorecard measure ${c.label} is missing its measured-on date (YYYY-MM-DD)`);
    if (typeof c.method !== "string" || c.method.length === 0) throw new Error(`Carried scorecard measure ${c.label} is missing its method`);
  }
  return { ratings, carried };
}

export function collectScorecardFacts(repoRoot: string, suite: SuiteResult | null): RepoFacts {
  const headSha = git(repoRoot, ["rev-parse", "HEAD"]);
  const branch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const headCommitDate = git(repoRoot, ["log", "-1", "--format=%cI", "HEAD"]);

  let baselineRef: string | null = null;
  for (const candidate of ["origin/main", "main"]) {
    if (gitOrNull(repoRoot, ["rev-parse", "--verify", "--quiet", candidate]) !== null) { baselineRef = candidate; break; }
  }
  const baselineSha = baselineRef ? git(repoRoot, ["rev-parse", baselineRef]) : null;
  const commitsAheadOfBaseline = baselineRef ? Number(git(repoRoot, ["rev-list", "--count", `${baselineRef}..HEAD`])) : null;
  const commitsBehindBaseline = baselineRef ? Number(git(repoRoot, ["rev-list", "--count", `HEAD..${baselineRef}`])) : null;

  const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    name?: string; version?: string;
    dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
  };
  const runtimeDependencies = Object.keys(pkg.dependencies ?? {}).sort();
  const devDependencyCount = Object.keys(pkg.devDependencies ?? {}).length;

  const srcDir = join(repoRoot, "src");
  const entries = readdirSync(srcDir).filter((f) => f.endsWith(".ts")).sort();
  const testFileNames = entries.filter((f) => f.endsWith(".test.ts"));
  const moduleNames = entries.filter((f) => !f.endsWith(".test.ts"));

  let staticTestCases = 0;
  for (const f of testFileNames) {
    const text = readFileSync(join(srcDir, f), "utf8");
    for (const line of text.split("\n")) if (/^\s*test\(/.test(line)) staticTestCases++;
  }
  const storeDoorModules: string[] = [];
  let scorecardSurfaces = 0;
  for (const f of moduleNames) {
    const text = readFileSync(join(srcDir, f), "utf8");
    if (text.includes("openDatabase(")) storeDoorModules.push(f.replace(/\.ts$/, ""));
    const surfaces = text.match(/export function [A-Za-z]+ScorecardText/g);
    if (surfaces) scorecardSurfaces += surfaces.length;
  }

  return {
    headSha,
    branch,
    headCommitDate,
    baselineRef,
    baselineSha,
    commitsAheadOfBaseline,
    commitsBehindBaseline,
    packageName: pkg.name ?? "(unnamed)",
    packageVersion: pkg.version ?? "(unversioned)",
    runtimeDependencies,
    devDependencyCount,
    srcModules: moduleNames.length,
    testFiles: testFileNames.length,
    staticTestCases,
    storeDoorModules,
    scorecardSurfaces,
    suite,
  };
}

const RERUN_COMMAND = "node dist/cli.js scorecard generate --suite <captured node --test summary file> --out docs/SCORECARD.generated.md";

/** Render the scorecard document. Pure over its inputs: the same
 * facts, the same human inputs, and the same generated-at stamp
 * render byte-identical markdown. */
export function renderScorecardMarkdown(facts: RepoFacts, inputs: ScorecardInputs, generatedAt: string): string {
  const lines: string[] = [];
  lines.push("# S.A.M. Engineering Scorecard (generated)");
  lines.push("");
  lines.push("Generated by `src/scorecard.ts` from the repository itself. Do not hand-edit: regenerate.");
  lines.push("Every figure below is labeled by how it was obtained: **measured** by the generator,");
  lines.push("**carried** from a named earlier measurement (date and method printed), or **human-rated**");
  lines.push("(rater and date printed). A figure with no label does not appear in this document.");
  lines.push("");
  lines.push(`- Generated at: ${generatedAt} (the only run-varying line in this document)`);
  lines.push(`- Source commit: \`${facts.headSha}\``);
  lines.push(`- Source commit date: ${facts.headCommitDate}`);
  lines.push(`- Branch measured: \`${facts.branch}\``);
  if (facts.baselineRef) {
    lines.push(`- Baseline: \`${facts.baselineRef}\` at \`${facts.baselineSha}\`, ${facts.commitsAheadOfBaseline} commits ahead, ${facts.commitsBehindBaseline} behind`);
  } else {
    lines.push("- Baseline: no main ref found in this clone, so no commit distance is claimed");
  }
  lines.push(`- Re-run: \`${RERUN_COMMAND}\``);
  lines.push("");
  lines.push("## Measured from the codebase");
  lines.push("");
  lines.push("| Measure | Value | How obtained |");
  lines.push("|---|---|---|");
  lines.push(`| Package | ${facts.packageName} ${facts.packageVersion} | measured (package.json) |`);
  lines.push(`| Runtime dependencies | ${facts.runtimeDependencies.length} (${facts.runtimeDependencies.join(", ")}) | measured (package.json) |`);
  lines.push(`| Dev dependencies | ${facts.devDependencyCount} | measured (package.json) |`);
  lines.push(`| Source modules (src, non-test) | ${facts.srcModules} | measured (file inventory) |`);
  lines.push(`| Test files (src) | ${facts.testFiles} | measured (file inventory) |`);
  lines.push(`| Test cases (static count of test() declarations) | ${facts.staticTestCases} | measured (source scan; the suite run below is the authoritative count) |`);
  lines.push(`| Modules routing through the single openDatabase store door | ${facts.storeDoorModules.length} | measured (source scan) |`);
  lines.push(`| Daily-measurement scorecard surfaces (exported *ScorecardText) | ${facts.scorecardSurfaces} | measured (source scan) |`);
  if (facts.baselineRef) {
    lines.push(`| Commits ahead of ${facts.baselineRef} | ${facts.commitsAheadOfBaseline} | measured (git rev-list) |`);
  }
  lines.push("");
  lines.push("## Test suite");
  lines.push("");
  if (facts.suite) {
    lines.push(`Measured from a captured suite run (${facts.suite.source}):`);
    lines.push("");
    lines.push("| Measure | Value |");
    lines.push("|---|---|");
    lines.push(`| Tests run | ${facts.suite.total} |`);
    lines.push(`| Passed | ${facts.suite.pass} |`);
    lines.push(`| Failed | ${facts.suite.fail} |`);
  } else {
    lines.push("Not measured in this generation run: no captured suite summary was folded in.");
    lines.push("Re-run the generator with `--suite` after a suite run to measure this section.");
  }
  lines.push("");
  lines.push("## Carried measurements (not re-measured by this generator)");
  lines.push("");
  if (inputs.carried.length === 0) {
    lines.push("None carried.");
  } else {
    lines.push("| Measure | Value | Measured on | Method |");
    lines.push("|---|---|---|---|");
    for (const c of inputs.carried) lines.push(`| ${c.label} | ${c.value} | ${c.measuredOn} | ${c.method} |`);
  }
  lines.push("");
  lines.push("## Human-rated axes (judgment, not measurement)");
  lines.push("");
  lines.push("Rated by a human against the evidence named in each basis line. The generator");
  lines.push("carries these ratings forward verbatim from `docs/scorecard-ratings.json`; it");
  lines.push("does not compute, adjust, or re-derive them.");
  lines.push("");
  lines.push("| Axis | Rating / 10 | Rated by | Date | Basis |");
  lines.push("|---|---|---|---|---|");
  for (const r of inputs.ratings) lines.push(`| ${r.axis} | ${r.rating} | ${r.ratedBy} | ${r.date} | ${r.basis} |`);
  lines.push("");
  lines.push("## Store-door module inventory (measured)");
  lines.push("");
  lines.push("Source modules that reference `openDatabase(`, the single store door every");
  lines.push("persistent store routes through (discipline defined in `src/sqlite.ts`):");
  lines.push("");
  lines.push(facts.storeDoorModules.map((m) => `\`${m}\``).join(", "));
  lines.push("");
  lines.push("## Not measured here");
  lines.push("");
  lines.push("- Latency p50/p95, turn failure rates, and recovery numbers live in the box-side");
  lines.push("  activity ledger and the daily measurement stack, not in this repository; this");
  lines.push("  generator does not reach for them and does not estimate them.");
  lines.push("- The five experience dimensions in `docs/SCOREBOARD.md` (knows you cold, proves");
  lines.push("  what it says, does the work, is already there, anyone can run it) remain the");
  lines.push("  owner-experience definition of better; this document is the engineering");
  lines.push("  scorecard beside it, not a replacement for it.");
  lines.push("");
  return lines.join("\n");
}

/** The CLI verb's one entry point: measure the repo, fold in the
 * ratings input and any captured suite summary, render. */
export function generateScorecard(repoRoot: string, ratingsPath: string, suitePath: string | null, generatedAt: string): string {
  const inputs = loadScorecardInputs(ratingsPath);
  let suite: SuiteResult | null = null;
  if (suitePath !== null) {
    if (!existsSync(suitePath)) throw new Error(`Scorecard suite summary file does not exist: ${suitePath}`);
    suite = parseSuiteSummary(readFileSync(suitePath, "utf8"), `file ${suitePath}`);
    if (suite === null) throw new Error(`Scorecard suite summary file carries no complete node --test summary: ${suitePath}`);
  }
  const facts = collectScorecardFacts(repoRoot, suite);
  return renderScorecardMarkdown(facts, inputs, generatedAt);
}
