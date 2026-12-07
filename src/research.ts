import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { recordActivity } from "./activity.js";
import { errorReason } from "./error-reason.js";
import {
  addEdge, addNode, createGraph, getGraph, listEdges, listNodes,
  registerTaskKind, runGraph, type TaskNode,
} from "./task-graph.js";
import { createArtifact, getArtifact, type Artifact } from "./artifacts.js";
import { listReachChannels, reachChannelBlocker, runReach } from "./reach.js";
import { ChatStore } from "./chats.js";
import type { RunSource } from "./source-citations.js";
import { modelEndpoint, modelApiKey } from "./config-wizard.js";
import { modelRoutingTable } from "./model-routing.js";
import { OpenAICompatibleProvider } from "./openai-compatible.js";

/**
 * The Research Lab (#110): a research run as a first-class durable
 * object, not a chat turn that evaporates.
 *
 * A run is a record - question, scope notes, status, the recorded
 * sub-questions it was decomposed into, the sources it gathered,
 * and the findings artifact it drafted - persisted in
 * .sam/research.db through openDatabase, every stored shape graded
 * at read in the codebase's assert* discipline (a misshapen record
 * dies named at the read seam, shape only, never a value).
 *
 * Durability rides Lane I's task graph (#108), not a second model:
 * decomposition is a pure function of the question with no side
 * effects, so it lives on the run record; everything WITH side
 * effects - gathering sources, drafting the artifact - is a typed
 * graph node (research-gather / research-draft), claimed and
 * fenced by the graph's executor discipline. A process that dies
 * mid-gathering leaves a node stamped with a dead executor's id;
 * resuming the run re-enters runGraph, whose orphan sweep returns
 * the node to waiting or fails it by name when its attempts are
 * spent. Completed gather nodes are never re-executed: their
 * sources are already in the run's registry. On read, a run whose
 * graph has already closed is reconciled to its true terminal
 * state, so no run strands silently in a mid-state the work has
 * already left behind.
 *
 * Citations are the run's own registry, under the same honesty
 * rules as the chat citation registry (source-citations.ts): a
 * source enters only by being gathered through the existing reach
 * tools, it is numbered once per run, and only a registered number
 * may be cited in the findings. Drafting is deterministic code:
 * every claim taken from a source renders with its [n]; a claim
 * with no source renders in the "Sam's own reasoning" section,
 * marked as such, never dressed with a number; bracketed numbers
 * inside gathered text are stripped before they can pose as
 * citations, and a final validation pass strips any [n] the
 * registry does not hold and ledgers the rejection. A run that
 * gathers zero sources cannot close done: it closes failed by
 * name, and its artifact reports the gap instead of an answer.
 *
 * There is deliberately no chat tool for starting a run: a run is
 * a durable background object that outlives a turn, and wiring it
 * into the turn loop is a gate decision for Dip, not a default.
 * The doors are the CLI verbs (research start/list/show/resume)
 * and the artifact door the findings land behind.
 */

// ---------------------------------------------------------------- records

export const RESEARCH_RUN_STATUSES = ["open", "gathering", "drafting", "done", "failed"] as const;
export type ResearchRunStatus = typeof RESEARCH_RUN_STATUSES[number];

export interface ResearchSource {
  n: number;
  subQuestion: string;
  channel: string;
  title: string;
  url: string;
  text: string;
}

export interface ResearchRun {
  id: string;
  profile: string;
  question: string;
  scope: string;
  status: ResearchRunStatus;
  failureReason: string | null;
  subQuestions: string[];
  sources: ResearchSource[];
  artifactId: string | null;
  graphId: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export const RESEARCH_SUB_QUESTION_CAP = 6;
export const RESEARCH_GATHER_LIMIT = 6;

const RESEARCH_VALIDATION = [
  /^Research run status is not a known research run status$/,
  /^Research run question is not a valid research question$/,
  /^Research run scope is not a valid research scope$/,
  /^Research run sub-questions are not valid research sub-questions$/,
  /^Research run source is not a valid research source$/,
  /^Research run failure reason is not a valid research failure reason$/,
  /^Research run link is not a valid research run link$/,
  /^Research run stamps are not valid research run stamps$/,
];
function isResearchValidation(error: unknown): boolean {
  return error instanceof Error && RESEARCH_VALIDATION.some(re => re.test(error.message));
}

function isValidSource(value: unknown): value is ResearchSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Partial<ResearchSource>;
  return Number.isInteger(s.n) && (s.n as number) >= 1
    && typeof s.subQuestion === "string" && typeof s.channel === "string"
    && typeof s.title === "string" && typeof s.url === "string" && typeof s.text === "string";
}

export function assertResearchRunRecord(record: ResearchRun): void {
  if (typeof record.status !== "string" || !(RESEARCH_RUN_STATUSES as readonly string[]).includes(record.status)) throw Error("Research run status is not a known research run status");
  if (typeof record.question !== "string" || !record.question.trim()) throw Error("Research run question is not a valid research question");
  if (typeof record.scope !== "string") throw Error("Research run scope is not a valid research scope");
  if (!Array.isArray(record.subQuestions) || record.subQuestions.some(q => typeof q !== "string" || !q.trim())) throw Error("Research run sub-questions are not valid research sub-questions");
  if (!Array.isArray(record.sources) || record.sources.some(s => !isValidSource(s))) throw Error("Research run source is not a valid research source");
  const reasonOk = record.failureReason === null || (typeof record.failureReason === "string" && record.failureReason.trim().length > 0);
  if (!reasonOk || (record.status === "failed" && record.failureReason === null)) throw Error("Research run failure reason is not a valid research failure reason");
  const linkOk = (v: unknown) => v === null || (typeof v === "string" && v.trim().length > 0);
  if (!linkOk(record.artifactId) || !linkOk(record.graphId)) throw Error("Research run link is not a valid research run link");
  if (typeof record.createdAt !== "string" || !record.createdAt || typeof record.updatedAt !== "string" || !record.updatedAt
    || !(record.finishedAt === null || (typeof record.finishedAt === "string" && record.finishedAt.length > 0))) throw Error("Research run stamps are not valid research run stamps");
}

// ---------------------------------------------------------------- store

function dbFile(root: string): string { return join(resolve(root), ".sam", "research.db"); }
export function researchStoreExists(root: string): boolean { return existsSync(dbFile(root)); }

export function researchFailureSummary(phase: "read" | "write", reason: string): string {
  return "Research store " + phase + " failed: " + reason.slice(0, 160);
}
function recordStoreFailure(root: string, phase: "read" | "write", error: unknown): void {
  if (isResearchValidation(error)) return;
  try { recordActivity(root, "sam", "research-failed", researchFailureSummary(phase, errorReason(error))); } catch { /* the ledger must never mask the store error */ }
}

function openStore(root: string): Database.Database {
  mkdirSync(join(resolve(root), ".sam"), { recursive: true });
  const db = openDatabase(dbFile(root));
  db.exec("CREATE TABLE IF NOT EXISTS research_runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);");
  return db;
}

function putRun(root: string, run: ResearchRun): void {
  const db = openStore(root);
  try { db.prepare("INSERT OR REPLACE INTO research_runs (id, data) VALUES (?, ?)").run(run.id, JSON.stringify(run)); }
  catch (error) { recordStoreFailure(root, "write", error); throw error; } finally { db.close(); }
}

function readRuns(root: string, sql: string, params: unknown[]): ResearchRun[] {
  if (!researchStoreExists(root)) return [];
  const db = openStore(root);
  try {
    return (db.prepare(sql).all(...params) as Array<{ data: string }>)
      .map(row => { try { return JSON.parse(row.data) as ResearchRun; } catch { return null; } })
      .filter((r): r is ResearchRun => r !== null)
      .map(r => { assertResearchRunRecord(r); return r; });
  } catch (error) { recordStoreFailure(root, "read", error); throw error; } finally { db.close(); }
}

function rawRun(root: string, id: string): ResearchRun | null {
  return readRuns(root, "SELECT data FROM research_runs WHERE id = ?", [id])[0] ?? null;
}

function touchRun(root: string, run: ResearchRun, patch: Partial<ResearchRun>): ResearchRun {
  const next = { ...run, ...patch, updatedAt: new Date().toISOString() };
  putRun(root, next);
  return next;
}

// The ONE writers for the research lifecycle's ledger lines, so a
// parser can never drift from the seams it counts. Shapes carry
// counts and the run's first 8 id chars only - never a question, a
// source, or a finding.
export function researchStartedSummary(id: string): string {
  return "Research run " + id.slice(0, 8) + " started";
}
export function researchFinishedSummary(id: string, status: ResearchRunStatus, sources: number): string {
  return "Research run " + id.slice(0, 8) + " " + status + " with " + String(sources) + " source(s)";
}
export function researchCitationRejectionSummary(id: string, rejected: number, registered: number): string {
  return "Research run " + id.slice(0, 8) + ": the draft cited " + String(rejected) + " source number(s) outside the run's registered sources (" + String(registered) + " registered); the invalid citations were stripped and no source was listed for them";
}

// ---------------------------------------------------------------- run lifecycle

export function createResearchRun(root: string, input: { question: string; scope?: string; profile?: string }): ResearchRun {
  const question = (input.question ?? "").trim();
  if (!question) throw new Error("A research run needs a question");
  const now = new Date().toISOString();
  const run: ResearchRun = {
    id: randomUUID(),
    profile: input.profile?.trim() || "sam",
    question,
    scope: (input.scope ?? "").trim(),
    status: "open",
    failureReason: null,
    subQuestions: [],
    sources: [],
    artifactId: null,
    graphId: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  };
  putRun(root, run);
  recordActivity(root, run.profile, "research", researchStartedSummary(run.id));
  return run;
}

/**
 * Reconcile a run against its graph on read: a run left in a
 * mid-state whose graph has already closed takes the graph's true
 * terminal state (done when the draft landed with sources, failed
 * by name otherwise), so a reader never sees a run stranded in
 * "gathering" over work that finished or definitively failed. A
 * graph still open or running is left alone - resume is the act
 * that drives live work, never a read.
 */
function reconcileRun(root: string, run: ResearchRun): ResearchRun {
  if (run.status !== "gathering" && run.status !== "drafting") return run;
  if (!run.graphId) return run;
  const graph = getGraph(root, run.graphId);
  if (!graph || graph.status === "open" || graph.status === "running") return run;
  const nodes = listNodes(root, run.graphId);
  if (graph.status === "done" && run.artifactId) {
    if (run.sources.length > 0) return touchRun(root, run, { status: "done", failureReason: null, finishedAt: run.finishedAt ?? new Date().toISOString() });
    return touchRun(root, run, { status: "failed", failureReason: NO_SOURCES_REASON, finishedAt: run.finishedAt ?? new Date().toISOString() });
  }
  const failed = nodes.find(n => n.status === "failed");
  const blocked = nodes.find(n => n.status === "blocked");
  const reason = failed ? nodeFailureReason(failed) : blocked ? nodeFailureReason(blocked) : "The run's task graph closed " + graph.status + " without a draft";
  return touchRun(root, run, { status: "failed", failureReason: reason, finishedAt: run.finishedAt ?? new Date().toISOString() });
}

export function getResearchRun(root: string, id: string): ResearchRun | null {
  const run = rawRun(root, id);
  return run ? reconcileRun(root, run) : null;
}

export function listResearchRuns(root: string, profile?: string): ResearchRun[] {
  const runs = readRuns(root, "SELECT data FROM research_runs ORDER BY rowid", []);
  return runs.map(r => reconcileRun(root, r)).filter(r => !profile || r.profile === profile);
}

function describeRun(run: ResearchRun): string {
  return run.id + " (" + run.status + ", " + String(run.sources.length) + " source(s))";
}

function normalizeRunId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** The ONE source for a research door's unknown-id refusal: the
 *  value echoed, the workspace's runs named as the registry (id,
 *  status, and source count only - a question is owner content and
 *  never enters a refusal), and a fold correction when exactly one
 *  run id matches folded for case and separators. Null means the
 *  value IS an exact run id. */
export function researchRunBlocker(runs: readonly ResearchRun[], value: unknown): string | null {
  if (typeof value === "string" && runs.some(r => r.id === value)) return null;
  const registry = runs.length ? runs.map(describeRun).join(", ") : "none";
  const target = typeof value === "string" ? normalizeRunId(value) : "";
  const matches = target ? runs.filter(r => normalizeRunId(r.id) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown research run \"" + String(value) + "\". Research runs: " + registry + (fix ? ". Did you mean \"" + fix.id + "\"?" : "");
}

/** The CLI show / resume doors' gated read: the id resolves
 *  through researchRunBlocker before anything is read back or
 *  driven, so a wrong id refuses naming the registry instead of
 *  reading as a silent miss. */
export function findResearchRun(root: string, id: string): ResearchRun {
  const runs = listResearchRuns(root);
  const blocker = researchRunBlocker(runs, id);
  if (blocker) throw new Error(blocker);
  return runs.find(r => r.id === id) as ResearchRun;
}

// ---------------------------------------------------------------- door gates: profile and channel

/** The profile registry every research door resolves against -
 *  "sam", the implicit core profile, plus every registered
 *  agent, the same registry the artifact doors read. */
function researchProfileNames(root: string): string[] {
  const db = new ChatStore(root);
  try { return ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
}

function normalizeResearchProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The shared shape of every research door's profile refusal over
 *  the ONE profile registry: the value echoed, the registry
 *  named, and a fold correction when exactly one valid profile
 *  matches the bad name folded for case and separators. Null
 *  means the profile can be named. The store functions
 *  themselves stay permissive by design (a profile removed after
 *  a run names it leaves the record with its stored profile) -
 *  the gates live at the doors, where the artifacts gates live. */
function researchProfileRefusal(root: string, profile: string, where: string): string | null {
  const names = researchProfileNames(root);
  if (names.includes(profile)) return null;
  const target = normalizeResearchProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeResearchProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in " + where + ". Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

/** The ONE source for why a research run cannot be started for
 *  this profile: the name is not in the profile registry, so the
 *  run would be owned by no one - its record sits in the store
 *  under a profile that is no profile, and no profile's surface
 *  ever lists it as its own work. The CLI start door rides this
 *  source and refuses before the run is created. */
export function researchProfileBlocker(root: string, profile: string): string | null {
  return researchProfileRefusal(root, profile, "research start");
}

/** The ONE source for why research runs cannot be listed for
 *  this profile: the name is not in the profile registry, so no
 *  run was ever stored under it, yet the raw filter's honest
 *  answer was an EMPTY list - byte-identical to a registered
 *  profile that genuinely owns no runs. When exactly one valid
 *  profile matches the bad name folded for case and separators,
 *  the refusal names it. */
export function researchListProfileBlocker(root: string, profile: string): string | null {
  return researchProfileRefusal(root, profile, "research list filter");
}

/** The CLI research list door's gated read: a named --profile
 *  resolves through researchListProfileBlocker FIRST and only a
 *  resolved name is read, so its empty list then truly means
 *  that profile owns no runs. No --profile reads every run. */
export function findResearchRunsForList(root: string, profile?: string): ResearchRun[] {
  if (profile !== undefined) {
    const blocker = researchListProfileBlocker(root, profile);
    if (blocker) throw new Error(blocker);
  }
  return listResearchRuns(root, profile);
}

/** The research start door's channel resolution: the named
 *  channel resolves through reach's own ONE source
 *  (reachChannelBlocker over the live channel declaration)
 *  before a run is created, so a verifiably bad channel refuses
 *  at the door naming the declared registry. When the channel
 *  list itself is unreadable (agent-reach unavailable), the
 *  resolution reads null - availability is reach's data, not a
 *  door refusal: the run is created and its gathers read the
 *  channel's own verdict, closing failed by name if nothing can
 *  be gathered, exactly as runReach treats it. */
export async function resolveResearchChannel(channel: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  let channels;
  try { channels = await listReachChannels(env); } catch { return null; }
  return reachChannelBlocker(channels, channel);
}

/**
 * Add gathered items to the run's citation registry. Numbers are
 * assigned once per run in gather order; an item whose URL (or,
 * lacking one, whose title and opening text) is already registered
 * keeps its first number, so a source gathered twice is cited
 * once. Returns the registry entries for this sub-question after
 * the add - on a retry, the entries the first attempt registered.
 */
export function addResearchSources(root: string, runId: string, subQuestion: string, items: ResearchGatheredItem[]): ResearchSource[] {
  const run = rawRun(root, runId);
  if (!run) throw new Error("Unknown research run: " + runId);
  const keyOf = (title: string, url: string, text: string) => url ? "url:" + url : "title:" + title + "|" + text.slice(0, 80);
  const seen = new Set(run.sources.map(s => keyOf(s.title, s.url, s.text)));
  const sources = [...run.sources];
  for (const item of items) {
    const clean = cleanGatheredItem(item);
    const key = keyOf(clean.title, clean.url, clean.text);
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({
      n: sources.length + 1,
      subQuestion,
      channel: clean.channel,
      title: clean.title,
      url: clean.url,
      text: clean.text,
    });
  }
  if (sources.length !== run.sources.length) touchRun(root, run, { sources });
  return sources.filter(s => s.subQuestion === subQuestion);
}

// ---------------------------------------------------------------- the gather seam

export interface ResearchGatheredItem {
  title: string;
  url: string;
  text: string;
  channel: string;
}

function cleanText(value: unknown, cap: number): string {
  const clean = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return clean.length > cap ? clean.slice(0, cap - 1) + "…" : clean;
}

function cleanGatheredItem(item: ResearchGatheredItem): ResearchGatheredItem {
  return {
    title: cleanText(item?.title, 200),
    url: cleanText(item?.url, 500),
    text: cleanText(item?.text, 1500),
    channel: cleanText(item?.channel, 60) || "web",
  };
}

/** The two hands a run needs: decompose the question, and gather
 *  for one sub-question. Production rides the model (when one is
 *  configured) and the existing reach tools only; the battery
 *  injects stubs, so the loop is measured deterministically with
 *  no live web and no model keys. */
export interface ResearchDeps {
  decompose(question: string, scope: string): Promise<string[]>;
  gather(subQuestion: string): Promise<ResearchGatheredItem[]>;
}

/** The production decompose: the configured chat model, asked for
 *  one sub-question per line. No model configured - or a reply
 *  with nothing usable in it - decomposes to the question itself,
 *  recorded as the run's single sub-question. The fallback is a
 *  stated shape, never a silent invention of sub-questions. */
export function defaultDecompose(env: NodeJS.ProcessEnv = process.env): (question: string, scope: string) => Promise<string[]> {
  return async (question: string, scope: string) => {
    const endpoint = modelEndpoint(env);
    const key = modelApiKey(env);
    const model = modelRoutingTable(env).find(r => r.route === "chat")?.model ?? null;
    if (!endpoint || !key || !model) return [question];
    try {
      const provider = new OpenAICompatibleProvider(endpoint, key, 30_000);
      const prompt = [
        "Break this research question into 2 to 5 focused sub-questions that together answer it. Reply with one sub-question per line, no numbering, no commentary.",
        "Question: " + question,
        ...(scope ? ["Scope notes: " + scope] : []),
      ].join("\n");
      const res = await provider.complete({ model, messages: [{ role: "user", content: prompt }] });
      const lines = res.message.content.split("\n")
        .map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
        .filter(l => l.length > 0 && l.length <= 300);
      const subs = [...new Set(lines)].slice(0, RESEARCH_SUB_QUESTION_CAP);
      return subs.length ? subs : [question];
    } catch {
      return [question];
    }
  };
}

/** The production gather: agent-reach search on one channel,
 *  through runReach alone. A channel error is data in reach's
 *  contract and reads here as zero items for the sub-question;
 *  the run records the gap rather than dressing it up. */
export function reachGather(channel = "web", env: NodeJS.ProcessEnv = process.env): (subQuestion: string) => Promise<ResearchGatheredItem[]> {
  return async (subQuestion: string) => {
    const result = await runReach({ channel, action: "search", query: subQuestion, limit: RESEARCH_GATHER_LIMIT }, env);
    if (!result.ok || !Array.isArray(result.items)) return [];
    return result.items.map(item => ({
      title: typeof item.title === "string" ? item.title : "",
      url: typeof item.url === "string" ? item.url : "",
      text: typeof item.text === "string" ? item.text : "",
      channel: result.channel ?? channel,
    }));
  };
}

export function defaultResearchDeps(env: NodeJS.ProcessEnv = process.env, opts: { channel?: string } = {}): ResearchDeps {
  return { decompose: defaultDecompose(env), gather: reachGather(opts.channel ?? "web", env) };
}

// ---------------------------------------------------------------- drafting

/** The claim text a source contributes: its gathered text with
 *  every bracketed-number token removed BEFORE it can pose as a
 *  citation (gathered text is untrusted data; the forgery rules
 *  are the feature), capped, falling back to the title when the
 *  item carried no text. */
export function claimTextFor(source: ResearchSource): string {
  const raw = source.text.trim() ? source.text : source.title;
  return raw.replace(/\[\d+\]/g, "").replace(/\s+/g, " ").replace(/ +([.,;:!?])/g, "$1").trim().slice(0, 400);
}

export function sourceDescriptor(source: ResearchSource): string {
  if (source.title && source.url) return source.title + " - " + source.url;
  return source.title || source.url || "untitled source";
}

/** The citation validation pass, the run-registry sibling of
 *  processReplySources: a [n] token the registry does not hold is
 *  a fabrication shape - it is stripped and counted; [0] and
 *  bracketed numbers of 4+ digits are never citations and pass
 *  through. Returns the cleaned text and the rejected numbers. */
export function stripUnregisteredCitations(text: string, registered: ReadonlySet<number>): { text: string; rejected: number[] } {
  const rejected: number[] = [];
  const cleaned = text.replace(/\[(\d{1,3})\]/g, (match, num: string) => {
    const n = Number.parseInt(num, 10);
    if (n >= 1 && registered.has(n)) return match;
    if (n >= 1) { rejected.push(n); return ""; }
    return match;
  });
  return { text: rejected.length ? cleaned.replace(/ {2,}/g, " ").replace(/ +([.,;:!?])/g, "$1") : cleaned, rejected };
}

export interface ComposedFindings {
  markdown: string;
  rejected: number[];
  sourcedClaims: number;
  reasoningClaims: number;
}

/**
 * Compose the findings document from the run record alone -
 * deterministic, no model call. Every sourced claim carries its
 * registry number; every sub-question the sources do not answer
 * contributes a claim to the Sam's-own-reasoning section, marked
 * as reasoning with no number; the document closes with the
 * canonical Sources list built from the registry itself. The
 * assembled text rides the validation pass before it is stored,
 * so what lands in the artifact can cite only what was gathered.
 */
export function composeFindings(run: ResearchRun): ComposedFindings {
  const lines: string[] = [];
  lines.push("# Research: " + run.question);
  lines.push("");
  if (run.scope) lines.push("Scope: " + run.scope);
  const reasoning: string[] = [];
  let sourcedClaims = 0;
  if (run.sources.length === 0) {
    lines.push("This run gathered no sources. The findings below report the gap rather than an answer: nothing here is presented as sourced fact.");
  } else {
    lines.push("Gathered " + String(run.sources.length) + " source(s) across " + String(run.subQuestions.length) + " sub-question(s).");
  }
  for (const subQuestion of run.subQuestions) {
    lines.push("");
    lines.push("## " + subQuestion);
    const mine = run.sources.filter(s => s.subQuestion === subQuestion);
    if (!mine.length) {
      lines.push("No sources were gathered for this sub-question.");
      reasoning.push("The gathered sources do not answer this part of the question: " + subQuestion);
      continue;
    }
    for (const source of mine) {
      lines.push("- " + claimTextFor(source) + " [" + String(source.n) + "]");
      sourcedClaims += 1;
    }
  }
  if (reasoning.length) {
    lines.push("");
    lines.push("## Sam's own reasoning");
    for (const claim of reasoning) lines.push("- _Sam's own reasoning (no source):_ " + claim);
  }
  if (run.sources.length) {
    lines.push("");
    lines.push("## Sources");
    for (const source of run.sources) lines.push("[" + String(source.n) + "] " + sourceDescriptor(source));
  }
  const registered = new Set(run.sources.map(s => s.n));
  const { text, rejected } = stripUnregisteredCitations(lines.join("\n"), registered);
  return { markdown: text, rejected, sourcedClaims, reasoningClaims: reasoning.length };
}

// ---------------------------------------------------------------- the run loop, on the task graph

registerTaskKind({ name: "research-gather", input: { subQuestion: "string" }, output: { found: "number", sourceNumbers: "number[]" } });
registerTaskKind({ name: "research-draft", input: { question: "string" }, output: { artifactId: "string" } });

export const NO_SOURCES_REASON = "Research run gathered no sources for any sub-question; the findings artifact reports the gap";

function nodeFailureReason(node: TaskNode): string {
  return "Node " + node.key + " (" + node.kind + ") did not land: " + (node.error ?? node.status);
}

function gatherNodeKey(index: number): string {
  return "gather-" + String(index + 1);
}

/** Build the run's graph once, idempotently: one gather node per
 *  recorded sub-question and one draft node depending on all of
 *  them. Safe to re-enter after a crash mid-build - existing nodes
 *  and edges are the record and are not duplicated. */
function buildResearchGraph(root: string, run: ResearchRun): string {
  let graphId = run.graphId;
  if (!graphId || !getGraph(root, graphId)) {
    const graph = createGraph(root, { name: "research: " + run.question.slice(0, 60), profile: run.profile });
    graphId = graph.id;
    run = touchRun(root, run, { graphId });
  }
  const nodes = listNodes(root, graphId);
  const keys = new Set(nodes.map(n => n.key));
  run.subQuestions.forEach((subQuestion, i) => {
    const key = gatherNodeKey(i);
    if (!keys.has(key)) addNode(root, graphId as string, { key, kind: "research-gather", input: { subQuestion } });
  });
  if (!keys.has("draft")) addNode(root, graphId, { key: "draft", kind: "research-draft", input: { question: run.question } });
  const edges = listEdges(root, graphId);
  run.subQuestions.forEach((_, i) => {
    const from = gatherNodeKey(i);
    if (!edges.some(e => e.from === "draft" && e.to === from && e.type === "depends-on")) {
      addEdge(root, graphId as string, { from: "draft", to: from, type: "depends-on" });
    }
  });
  return graphId;
}

function researchWorker(root: string, runId: string, deps: ResearchDeps): (node: TaskNode) => Promise<Record<string, unknown>> {
  return async (node: TaskNode) => {
    if (node.kind === "research-gather") {
      const subQuestion = String(node.input.subQuestion);
      const items = await deps.gather(subQuestion);
      const mine = addResearchSources(root, runId, subQuestion, items);
      return { found: mine.length, sourceNumbers: mine.map(s => s.n) };
    }
    if (node.kind === "research-draft") {
      const before = rawRun(root, runId);
      if (!before) throw new Error("Unknown research run: " + runId);
      touchRun(root, before, { status: "drafting" });
      // A draft retried after its artifact id reached the run
      // record never mints a second artifact: the first landed
      // artifact is the run's findings, by id.
      if (before.artifactId) return { artifactId: before.artifactId };
      const composed = composeFindings(before);
      if (composed.rejected.length) {
        recordActivity(root, before.profile, "research", researchCitationRejectionSummary(runId, composed.rejected.length, before.sources.length));
      }
      const artifact = createArtifact(root, {
        profile: before.profile,
        title: ("Research: " + before.question).slice(0, 160),
        kind: "markdown",
        content: composed.markdown,
        jobId: runId,
        sources: before.sources.map((s): RunSource => ({ n: s.n, kind: "web", descriptor: sourceDescriptor(s) })),
      });
      touchRun(root, before, { artifactId: artifact.id });
      return { artifactId: artifact.id };
    }
    throw new Error("Unknown research node kind: " + node.kind);
  };
}

function finalizeRun(root: string, run: ResearchRun): ResearchRun {
  const nodes = listNodes(root, run.graphId as string);
  const draft = nodes.find(n => n.key === "draft");
  const failed = nodes.find(n => n.status === "failed");
  const blocked = nodes.find(n => n.status === "blocked");
  let done: ResearchRun;
  if (draft?.status === "done" && run.artifactId) {
    done = run.sources.length > 0
      ? touchRun(root, run, { status: "done", failureReason: null, finishedAt: new Date().toISOString() })
      : touchRun(root, run, { status: "failed", failureReason: NO_SOURCES_REASON, finishedAt: new Date().toISOString() });
  } else if (failed) {
    done = touchRun(root, run, { status: "failed", failureReason: nodeFailureReason(failed), finishedAt: new Date().toISOString() });
  } else if (blocked) {
    done = touchRun(root, run, { status: "failed", failureReason: nodeFailureReason(blocked), finishedAt: new Date().toISOString() });
  } else {
    done = touchRun(root, run, { status: "failed", failureReason: "The run's task graph closed without a landed draft", finishedAt: new Date().toISOString() });
  }
  recordActivity(root, done.profile, "research", researchFinishedSummary(done.id, done.status, done.sources.length));
  return done;
}

/**
 * Drive a run to its close: decompose if not yet decomposed
 * (recorded on the run), build the graph if not yet built, then
 * run it - the graph's own resume sweep fences any node a dead
 * executor left behind. Terminal runs return as they are. This is
 * the one driver behind both `research start` and
 * `research resume`; the difference is only whether the run was
 * just created.
 */
export async function advanceResearchRun(root: string, runId: string, deps: ResearchDeps): Promise<ResearchRun> {
  let run = getResearchRun(root, runId);
  if (!run) throw new Error("Unknown research run: " + runId);
  if (run.status === "done" || run.status === "failed") return run;
  if (!run.subQuestions.length) {
    const raw = await deps.decompose(run.question, run.scope);
    const subs = [...new Set((Array.isArray(raw) ? raw : []).map(q => typeof q === "string" ? q.trim() : "").filter(Boolean))].slice(0, RESEARCH_SUB_QUESTION_CAP);
    run = touchRun(root, run, { subQuestions: subs.length ? subs : [run.question], status: "gathering" });
  }
  const graphId = buildResearchGraph(root, run);
  run = rawRun(root, runId) ?? run;
  if (run.status === "open") run = touchRun(root, run, { status: "gathering" });
  await runGraph(root, graphId, researchWorker(root, runId, deps));
  const fresh = rawRun(root, runId);
  if (!fresh) throw new Error("Unknown research run: " + runId);
  return finalizeRun(root, fresh);
}

export async function startResearchRun(root: string, input: { question: string; scope?: string; profile?: string }, deps: ResearchDeps): Promise<ResearchRun> {
  const run = createResearchRun(root, input);
  return advanceResearchRun(root, run.id, deps);
}

export async function resumeResearchRun(root: string, id: string, deps: ResearchDeps): Promise<ResearchRun> {
  const run = findResearchRun(root, id);
  return advanceResearchRun(root, run.id, deps);
}

/** The findings artifact behind the run, or null when the run has
 *  not drafted one - the read the artifact door and `research
 *  show` share. */
export function researchArtifact(root: string, run: ResearchRun): Artifact | null {
  return run.artifactId ? getArtifact(root, run.artifactId, run.profile) : null;
}
