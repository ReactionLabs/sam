import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectScorecardFacts,
  generateScorecard,
  loadScorecardInputs,
  parseSuiteSummary,
  renderScorecardMarkdown,
  type RepoFacts,
  type ScorecardInputs,
} from "./scorecard.js";

// The generated engineering scorecard (initiative direction 7):
// its whole value is provenance discipline, so the tests pin the
// discipline, not the numbers. A suite summary that does not
// parse must render as "not measured", never as a guess; a human
// rating without its rater, date, or basis must refuse to load,
// so a later edit cannot strip the provenance and leave a bare
// number standing; and the render must be a pure function of its
// inputs, because a scorecard two runs disagree on is worse than
// the stale hand-written one it replaces.

const REPO_ROOT = process.cwd();

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-scorecard-"));
}

const INPUTS: ScorecardInputs = {
  ratings: [
    { axis: "Architecture", rating: 7.5, ratedBy: "test rater", date: "2026-12-06", basis: "test basis line" },
  ],
  carried: [
    { label: "Cold install", value: "100 seconds", measuredOn: "2026-11-14", method: "timed cold walk" },
  ],
};

function facts(overrides: Partial<RepoFacts> = {}): RepoFacts {
  return {
    headSha: "abc123",
    branch: "dip/mita/sam-scorecard",
    headCommitDate: "2026-12-06T22:00:00-05:00",
    baselineRef: "origin/main",
    baselineSha: "def456",
    commitsAheadOfBaseline: 587,
    commitsBehindBaseline: 0,
    packageName: "sam-agent-commander",
    packageVersion: "0.3.0",
    runtimeDependencies: ["better-sqlite3", "commander"],
    devDependencyCount: 3,
    srcModules: 152,
    testFiles: 816,
    staticTestCases: 4766,
    storeDoorModules: ["actions", "chats"],
    scorecardSurfaces: 140,
    suite: { total: 4761, pass: 4760, fail: 1, source: "file suite.txt" },
    ...overrides,
  };
}

test("scorecard: the TAP suite summary parses whole, and only whole", () => {
  const tap = "# tests 4761\n# suites 0\n# pass 4760\n# fail 1\n# cancelled 0\n";
  assert.deepEqual(parseSuiteSummary(tap, "file x"), { total: 4761, pass: 4760, fail: 1, source: "file x" });
  const spec = "ℹ tests 4761\nℹ suites 0\nℹ pass 4760\nℹ fail 1\n";
  assert.deepEqual(parseSuiteSummary(spec, "file y"), { total: 4761, pass: 4760, fail: 1, source: "file y" });
  assert.equal(parseSuiteSummary("# tests 4761\n# pass 4760\n", "file z"), null, "a partial summary is no summary");
  assert.equal(parseSuiteSummary("the suite was great, trust me", "file z"), null, "prose never parses as a measurement");
});

test("scorecard: a rating without provenance refuses to load, by name", () => {
  const dir = scratch();
  try {
    const write = (ratings: unknown) => {
      const p = join(dir, "ratings.json");
      writeFileSync(p, JSON.stringify({ ratings, carried: [] }));
      return p;
    };
    assert.throws(
      () => loadScorecardInputs(write([{ axis: "Memory", rating: 7, ratedBy: "", date: "2026-12-06", basis: "b" }])),
      /missing its rater/,
    );
    assert.throws(
      () => loadScorecardInputs(write([{ axis: "Memory", rating: 7, ratedBy: "r", date: "last Tuesday", basis: "b" }])),
      /missing its rating date/,
    );
    assert.throws(
      () => loadScorecardInputs(write([{ axis: "Memory", rating: 7, ratedBy: "r", date: "2026-12-06", basis: "" }])),
      /missing its one-line basis/,
    );
    assert.throws(
      () => loadScorecardInputs(write([{ axis: "Memory", rating: 42, ratedBy: "r", date: "2026-12-06", basis: "b" }])),
      /not a 0-10 number/,
    );
    const ok = loadScorecardInputs(write([{ axis: "Memory", rating: 7, ratedBy: "r", date: "2026-12-06", basis: "b" }]));
    assert.equal(ok.ratings.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("scorecard: the render is deterministic over its inputs", () => {
  const a = renderScorecardMarkdown(facts(), INPUTS, "2026-12-06T23:00:00.000Z");
  const b = renderScorecardMarkdown(facts(), INPUTS, "2026-12-06T23:00:00.000Z");
  assert.equal(a, b, "same facts, same inputs, same stamp: byte-identical document");
  const c = renderScorecardMarkdown(facts(), INPUTS, "2026-12-07T00:00:00.000Z");
  const stripStamp = (s: string) => s.split("\n").filter((l) => !l.startsWith("- Generated at:")).join("\n");
  assert.equal(stripStamp(a), stripStamp(c), "the generated-at stamp is the only line a new run may change");
});

test("scorecard: the document labels every figure's provenance and names its source commit", () => {
  const text = renderScorecardMarkdown(facts(), INPUTS, "2026-12-06T23:00:00.000Z");
  assert.match(text, /Source commit: `abc123`/);
  assert.match(text, /587 commits ahead/);
  assert.match(text, /Runtime dependencies \| 2 \(better-sqlite3, commander\)/);
  assert.match(text, /Human-rated axes \(judgment, not measurement\)/);
  assert.match(text, /\| Architecture \| 7\.5 \| test rater \| 2026-12-06 \| test basis line \|/);
  assert.match(text, /\| Cold install \| 100 seconds \| 2026-11-14 \| timed cold walk \|/);
  assert.match(text, /Re-run: `node dist\/cli\.js scorecard generate/);
  assert.match(text, /Not measured here/);
});

test("scorecard: with no suite folded in, the suite section says so instead of guessing", () => {
  const text = renderScorecardMarkdown(facts({ suite: null }), INPUTS, "2026-12-06T23:00:00.000Z");
  assert.match(text, /Not measured in this generation run/);
  assert.doesNotMatch(text, /Tests run \|/);
});

test("scorecard: the facts collector measures the real repository it runs in", () => {
  const f = collectScorecardFacts(REPO_ROOT, null);
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  assert.equal(f.headSha, head, "the measured SHA is this tree's actual HEAD");
  assert.deepEqual(f.runtimeDependencies, ["better-sqlite3", "commander"], "the two-dependency discipline, measured not remembered");
  assert.equal(f.packageVersion, (JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string }).version);
  assert.ok(f.srcModules > 100, "module inventory is a real count");
  assert.ok(f.testFiles > 500, "test file inventory is a real count");
  assert.ok(f.staticTestCases > 4000, "static test() count is a real count");
  assert.ok(f.storeDoorModules.length > 40, "the store-door inventory is a real count");
  assert.ok(f.scorecardSurfaces > 100, "the measurement-stack inventory is a real count");
  if (f.baselineRef !== null) assert.ok((f.commitsAheadOfBaseline ?? 0) > 0, "the engine branch is ahead of its baseline");
});

test("scorecard: generation against the repo's own ratings input renders all seven audited axes", () => {
  const text = generateScorecard(REPO_ROOT, join(REPO_ROOT, "docs", "scorecard-ratings.json"), null, "2026-12-06T23:00:00.000Z");
  for (const axis of ["Architecture", "Memory", "Security", "Autonomy", "Product readiness", "Reliability & evidence discipline", "Interoperability (MCP)"]) {
    assert.match(text, new RegExp(`\\| ${axis.replace(/[()&]/g, "\\$&")} \\|`), `axis present: ${axis}`);
  }
  assert.match(text, /Cold install, clone to first answered chat/);
});
