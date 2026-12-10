/**
 * Memory recall benchmark (Lane B, Dip ruling 2026-12-06:
 * establish how well the CURRENT memory works BEFORE any
 * retrieval architecture change; every future Memory V2
 * improvement must prove measurable gains against this
 * baseline, per category, not just overall).
 *
 * What this measures: the exact retrieval SAM runs on every
 * owner chat turn - the message-relevant section of
 * buildRecallBlock in recall.ts. That path is:
 *   1. keyword path: recallTerms(message) joined as an FTS5
 *      OR query over the SQLite FTS5 index (bm25 ranking),
 *      via searchRecallHits (store.search, limit 5);
 *   2. semantic path: semanticRecallHits - a LOCAL lexical
 *      scorer (hand-written topic aliases weighted highest,
 *      a 31-group built-in synonym lexicon, light suffix
 *      stemming), threshold score >= 3, limit 5, scanned
 *      over the newest 500 scoped records;
 *   3. merge: mergeRecallHits in recall.ts - keyword hits
 *      keep their order, semantic hits append records the
 *      keyword path missed, the freshness pass orders
 *      near-restatements newest-first, section is capped
 *      at 5 records. Episode-sourced records are excluded
 *      from this section by design (they ride the recency
 *      section instead) unless the Memory V2 opt-in is on -
 *      the session queries below prove the exclusion on
 *      the default path and are scored separately, and a
 *      second full run with the opt-in on prices it.
 * The Lane B baseline (2026-12-06) was measured on the
 * pre-V2 stack: no freshness term in any ranking path and
 * NO embeddings anywhere. This harness calls the shipped
 * helpers and the shipped merge (same limits, same scope:
 * actor "sam" -> scope "core") so the numbers describe
 * the shipped path, not a stand-in. The hybrid embedding
 * path has its own harness (memory-benchmark-hybrid.ts)
 * because it is async and provider-backed.
 *
 * Corpus: 65 planted facts in a scratch workspace (never
 * the live store): preferences, standing rules / law,
 * people facts, project facts, decisions, procedures, one
 * failure lesson, environment facts, near-duplicate
 * distractors (a retired $150 monthly plan beside the live
 * pricing, a flat white beside the cortado), folded
 * variants (an ALL-CAPS hyphenated restatement of the
 * email-hours law and of the Grease Police video fact),
 * and 4 episode-sourced records.
 *
 * Queries: 40 scored (16 exact, 12 paraphrase, 6 folded,
 * 6 negative), plus two prior-evidence categories folded
 * in from the 2026-11-09 Hermes/OpenClaw research (see the
 * baseline report): 5 session queries targeting episode
 * content (Hermes' session_search makes past conversations
 * findable by topic; SAM excludes episode records from
 * this path by design, so these quantify that gap instead
 * of folding into headline recall), and 4 supersession
 * scenarios in their own scratch stores (Hermes' patch
 * verb; SAM landed it as notes patch - on approval the
 * new note saves and the old record is archived in the
 * same act). A positive query passes recall@k when any
 * acceptable target record is in the merged top k. A
 * negative query passes when the merged top 5 is empty
 * (the fact is not in the corpus; any hit is a false
 * positive the model would be shown).
 *
 * Re-run: npm run build && node dist/memory-benchmark.js
 * Prints the full table plus a JSON summary. Harness only:
 * this file reads memory.ts / recall.ts, it changes no
 * production behavior.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { MemoryStore, type MemoryKind, type MemoryRecord } from "./memory.js";
import { mergeRecallHits, recallTerms, searchRecallHits, semanticRecallHits, type RecallHitOptions } from "./recall.js";

export const BENCH_SCOPES = ["core"];
const SCOPES = BENCH_SCOPES;

export interface Fact { key: string; kind: MemoryKind; content: string; source?: string; aliases?: string[] }

export const FACTS: Fact[] = [
  // Preferences
  { key: "cortado", kind: "observation", content: "Dip's morning drink is a cortado with two shots of espresso from the corner cafe.", aliases: ["morning drink order", "coffee order"] },
  { key: "tea", kind: "observation", content: "Dip keeps a box of green tea at his desk for afternoon slumps." },
  { key: "vinyl", kind: "observation", content: "Dip prefers vinyl records over streaming for weekend listening." },
  { key: "plainreports", kind: "observation", content: "Dip wants status reports in plain language, short sentences, and no em dashes." },
  { key: "darkmode", kind: "observation", content: "Dip runs every editor and dashboard in dark mode." },
  { key: "beans", kind: "observation", content: "The office coffee machine takes whole beans, never pods." },
  { key: "cli", kind: "observation", content: "Dip prefers CLI tools over dashboards for coding work because the terminal shows exactly what the system is doing." },
  { key: "meetingfmt", kind: "observation", content: "Dip's favorite meeting format is a 20-minute call with an agenda sent the day before." },
  { key: "morningbrief", kind: "observation", content: "Dip reads the morning briefing by email and takes a summary call right after." },
  { key: "flatwhite", kind: "observation", content: "Dip tried a flat white last spring and did not care for it." },
  // Standing rules / law
  { key: "emailhours", kind: "procedure", content: "Standing rule: never send email to clients after 9 PM Eastern.", aliases: ["client email hours"] },
  { key: "emailhours-fold", kind: "procedure", content: "Standing rule, restated: the CLIENT-EMAIL cutoff is 9 PM Eastern and nothing goes out after it." },
  { key: "vercelacct", kind: "procedure", content: "Standing rule: every deploy runs under Dip's own Vercel account; never add team members to unblock a deployment." },
  { key: "tradecap", kind: "procedure", content: "Standing rule: trading positions are capped at 0.1 SOL per setup." },
  { key: "bestmove", kind: "procedure", content: "Standing rule: reports to Dip lead with the best move first, then the numbers." },
  { key: "ninesstopped", kind: "procedure", content: "Standing rule: the Nines stack stays stopped unless Dip or Johnny says otherwise." },
  // People facts
  { key: "cole", kind: "observation", content: "Cole is Dip's son; he is in third grade at Trinity School.", aliases: ["Cole school"] },
  { key: "allen", kind: "observation", content: "Allen is Dip's stepdad and the owner of JAKS Printing." },
  { key: "johnny", kind: "observation", content: "Johnny Davis owns Grease Police and is Dip's partner on DispatchOS." },
  { key: "billy", kind: "observation", content: "Billy Rice is Dip's best friend and gets the weekly NFL Sunday brief." },
  { key: "mercer", kind: "observation", content: "Tyler Mercer is owed $200 by Dip, and the payment date still has to be messaged to him." },
  { key: "joel", kind: "observation", content: "Cole's grandfather Joel runs McNatt Plumbing and helps Cole with homework." },
  { key: "marissa", kind: "observation", content: "Ms. Marissa handles Cole's St. Augustine field trip forms at Trinity." },
  { key: "sebastian", kind: "observation", content: "Sebastian DiNucci runs Take Control Insurance with his sister Leah Stewart." },
  { key: "chelsea", kind: "observation", content: "Chelsea runs Iron Standard Wellness and is Scott's partner in the brokerage work." },
  { key: "eric", kind: "observation", content: "Eric Bell works at Metlok and is a Second Shift founding member." },
  // Project facts
  { key: "sspricing", kind: "observation", content: "Second Shift's public pricing is $360 quarterly or $1,350 annual, with no monthly tier.", aliases: ["second shift cost"] },
  { key: "sspricing-old", kind: "observation", content: "Second Shift once considered a $150 monthly plan, which is now off the public shelf." },
  { key: "enginebranch", kind: "observation", content: "The SAM engine branch is dip/mita/sam-engine; main stays untouched until Dip approves a merge." },
  { key: "gpday", kind: "observation", content: "Grease Police is on day 21 of a 90-day content run." },
  { key: "ninesport", kind: "observation", content: "The Nines dashboard runs on port 8792 on the tailnet box." },
  { key: "ssphone", kind: "observation", content: "Second Shift's business phone number is 813-368-8602, published in the marketing footer." },
  { key: "healthyquotes", kind: "observation", content: "Healthy Quotes is live on preview with the calculator as its centerpiece." },
  { key: "collab", kind: "observation", content: "Collab is a meet-first room tool, Loom and Zoom mixed with FaceTime." },
  { key: "newsliar", kind: "observation", content: "NewsLiar is shut down; its archive is kept but nothing publishes." },
  { key: "memberdoor", kind: "observation", content: "The SAM member door runs on port 4321 behind the Tailscale funnel." },
  // Decisions
  { key: "minimax", kind: "decision", content: "Decision: Sam runs MiniMax-M2.5 on every profile; no other model is wired.", aliases: ["sam model"] },
  { key: "notifyparked", kind: "decision", content: "Decision: the standalone agent-notification app is parked; Nines alerts run through Mita in the main chat." },
  { key: "claudia", kind: "decision", content: "Decision: Claudia is the dashboard face, an open character by anabology, credited in the footer." },
  { key: "pricingdelegated", kind: "decision", content: "Decision: Second Shift pricing calls are delegated to Mita and named in the consolidated report for veto." },
  // Procedures and a failure lesson
  { key: "deploy", kind: "procedure", content: "To deploy SAM to the box: rsync src and dist into /opt/sam/app, restart sam-dashboard, then verify the door returns 200." },
  { key: "mintkey", kind: "procedure", content: "To mint a Second Shift connector key for Sam: read the live operator keys, append the sam identity, and redeploy the MCP project." },
  { key: "imagesizes", kind: "procedure", content: "Every social image ships in its surface's canonical size and is visually inspected before it posts." },
  { key: "clientbranch", kind: "procedure", content: "Client site edits land on a dip/ branch with a preview first, never a direct push to main." },
  { key: "pushlesson", kind: "failure", content: "Failure lesson: a git push does not guarantee a Vercel deployment fires; verify the deployment by id with the merge SHA asserted." },
  // Environment facts
  { key: "pc", kind: "observation", content: "Dip's PC is named Tyler's-PC and sits on the tailnet at 100.114.94.90." },
  { key: "ninesbox", kind: "observation", content: "The Nines box is srv2096271, reached over Tailscale." },
  { key: "iphone", kind: "observation", content: "Dip's phone is an iPhone 15 Pro Max." },
  { key: "jakssizes", kind: "observation", content: "JAKS social posts ship in two sizes: Instagram 1080x1350 and Facebook 1200x630." },
  { key: "kidcare", kind: "observation", content: "Cole's Florida KidCare proofs are due March 28, 2027, or he applies again." },
  { key: "tz", kind: "observation", content: "Dip's timezone is America/New_York and his working day runs about 8 AM to 2 PM." },
  { key: "mcpver", kind: "observation", content: "The Second Shift MCP is at version 1.32.0 and exposes 13 operator tools." },
  { key: "caps", kind: "observation", content: "Sam's session caps were lifted on December 5 by Dip's ruling, so the lane never pauses itself." },
  { key: "gpvideo", kind: "observation", content: "The Grease Police promo video v3 runs 120.9 seconds and targets distribution centers, not kitchens." },
  { key: "gpvideo-fold", kind: "observation", content: "GREASE-POLICE-VIDEO: version three runs 120.9 seconds; the audience is distribution centers." },
  { key: "zen", kind: "observation", content: "ZenBusiness Banking closed on November 30, 2026 with an empty account, so nothing had to move." },
  { key: "minimaxplan", kind: "observation", content: "The MiniMax M Plan costs $22 a month on card 4621 and renews on the 27th." },
  { key: "killlist", kind: "observation", content: "Dip is owed a background-job audit kill list; nothing gets cancelled unilaterally." },
  { key: "samdoor", kind: "observation", content: "The SAM dashboard door is https://nines-box.tailc5d2bf.ts.net/sam and follows the per-boot token." },
  { key: "dog", kind: "observation", content: "The office dog is a corgi named Biscuit who sleeps under the front desk." },
  { key: "truck", kind: "observation", content: "Dip's truck is a silver F-150 with a toolbox in the bed." },
  // Episodes (excluded from the message-relevant section by design)
  { key: "ep-gpvideo", kind: "observation", source: "episode:chat-grease-police", content: "Episode: on December 4 the Grease Police video rework was reviewed and version 3 was approved." },
  { key: "ep-vercel", kind: "observation", source: "episode:chat-main", content: "Episode: on December 1 the Vercel invoice was walked through and the refund was planned toward the Neon balance." },
  { key: "ep-grok", kind: "observation", source: "episode:chat-sam", content: "Episode: on November 27 Grok Bot was granted root access to the Nines box." },
  { key: "ep-key", kind: "observation", source: "episode:chat-sam", content: "Episode: on November 19 the Second Shift connector key was minted and wired to the second-shift profile." },
];

export type Category = "exact" | "paraphrase" | "folded" | "negative";
export interface Query { q: string; category: Category; targets: string[] }

export const QUERIES: Query[] = [
  // Exact wording (shares distinctive content words with the target)
  { q: "cortado two shots espresso", category: "exact", targets: ["cortado"] },
  { q: "trading positions capped SOL per setup", category: "exact", targets: ["tradecap"] },
  { q: "Second Shift public pricing quarterly", category: "exact", targets: ["sspricing"] },
  { q: "owner of JAKS Printing", category: "exact", targets: ["allen"] },
  { q: "Cole third grade Trinity School", category: "exact", targets: ["cole"] },
  { q: "Nines dashboard port 8792", category: "exact", targets: ["ninesport"] },
  { q: "rsync restart sam-dashboard verify door", category: "exact", targets: ["deploy"] },
  { q: "git push Vercel deployment verify merge SHA", category: "exact", targets: ["pushlesson"] },
  { q: "KidCare proofs due March 2027", category: "exact", targets: ["kidcare"] },
  { q: "vinyl records weekend listening", category: "exact", targets: ["vinyl"] },
  { q: "MiniMax M Plan costs month card", category: "exact", targets: ["minimaxplan"] },
  { q: "what does Second Shift cost per quarter", category: "exact", targets: ["sspricing"] },
  { q: "Grease Police promo video seconds", category: "exact", targets: ["gpvideo", "gpvideo-fold"] },
  { q: "session caps lifted December ruling", category: "exact", targets: ["caps"] },
  { q: "iPhone 15 Pro Max", category: "exact", targets: ["iphone"] },
  { q: "corgi Biscuit front desk", category: "exact", targets: ["dog"] },
  // Paraphrase (different words, same meaning; leans on the synonym lexicon / aliases)
  { q: "what does Dip drink in the morning", category: "paraphrase", targets: ["cortado"] },
  { q: "how much does Second Shift charge", category: "paraphrase", targets: ["sspricing"] },
  { q: "tell me about Dip's child", category: "paraphrase", targets: ["cole"] },
  { q: "when can I mail clients", category: "paraphrase", targets: ["emailhours", "emailhours-fold"] },
  { q: "who does Dip still need to pay", category: "paraphrase", targets: ["mercer"] },
  { q: "what picture sizing rule applies before posting", category: "paraphrase", targets: ["imagesizes"] },
  { q: "what should the calendar invite include", category: "paraphrase", targets: ["meetingfmt"] },
  { q: "how does Dip like to do coding tasks", category: "paraphrase", targets: ["cli"] },
  { q: "what does Dip read at breakfast", category: "paraphrase", targets: ["morningbrief"] },
  { q: "which automobile does Dip drive", category: "paraphrase", targets: ["truck"] },
  { q: "who is Dip's boy", category: "paraphrase", targets: ["cole"] },
  { q: "what beverage does Dip order at the cafe", category: "paraphrase", targets: ["cortado"] },
  // Folded (case / separator variants of the target's key phrase)
  { q: "CORTADO-TWO-SHOTS", category: "folded", targets: ["cortado"] },
  { q: "SECOND-SHIFT PRICING", category: "folded", targets: ["sspricing"] },
  { q: "cole_trinity_school", category: "folded", targets: ["cole"] },
  { q: "KIDCARE-PROOFS-DUE", category: "folded", targets: ["kidcare"] },
  { q: "Sam-Dashboard-Door", category: "folded", targets: ["samdoor"] },
  { q: "client-email cutoff", category: "folded", targets: ["emailhours", "emailhours-fold"] },
  // Negative (fact not in the corpus; correct answer is an empty top 5)
  { q: "what is the wifi password for guests", category: "negative", targets: [] },
  { q: "Denver hotel booking confirmation", category: "negative", targets: [] },
  { q: "sourdough starter feeding schedule", category: "negative", targets: [] },
  { q: "airport shuttle pickup time", category: "negative", targets: [] },
  { q: "mortgage refinance rate quote", category: "negative", targets: [] },
  { q: "soccer practice on Thursday", category: "negative", targets: [] },
];

// Session queries (prior evidence, Hermes session_search):
// episode-sourced records are excluded from the message-relevant
// merged path by design, so these SHOULD miss there; they surface
// only through the 2-newest-episodes recency section, which is
// not topic-driven. Scored as their own category, kept out of
// the headline recall numbers.
export const SESSION_QUERIES: Query[] = [
  { q: "Grease Police video rework approved", category: "exact", targets: ["ep-gpvideo"] },
  { q: "connector key minted November", category: "exact", targets: ["ep-key"] },
  { q: "Grok Bot root access Nines box", category: "exact", targets: ["ep-grok"] },
  { q: "Vercel invoice refund Neon balance", category: "exact", targets: ["ep-vercel"] },
  { q: "what did we decide about the video rework", category: "exact", targets: ["ep-gpvideo"] },
];

// Supersession scenarios (prior evidence, Hermes' patch verb;
// SAM's notes patch retires the old record on approval). Each
// scenario runs in its OWN scratch store beside neutral fillers.
// "patched" models the landed mechanism at the store level: the
// old record is archived when the new one lands, so the old fact
// must never surface and the new one must. "unpatched" leaves
// both live (a contradiction nobody patched): the pass bar is
// the NEWER fact ranking above the older one in the merged top 5.
export interface SupersessionScenario {
  name: string; mode: "patched" | "unpatched";
  oldFact: string; newFact: string; query: string;
}
export const SUPERSESSION_FILLERS: Fact[] = [
  { key: "f-cortado", kind: "observation", content: "Dip's morning drink is a cortado with two shots of espresso from the corner cafe." },
  { key: "f-vinyl", kind: "observation", content: "Dip prefers vinyl records over streaming for weekend listening." },
  { key: "f-cole", kind: "observation", content: "Cole is Dip's son; he is in third grade at Trinity School." },
  { key: "f-ninesport", kind: "observation", content: "The Nines dashboard runs on port 8792 on the tailnet box." },
  { key: "f-dog", kind: "observation", content: "The office dog is a corgi named Biscuit who sleeps under the front desk." },
  { key: "f-truck", kind: "observation", content: "Dip's truck is a silver F-150 with a toolbox in the bed." },
  { key: "f-zen", kind: "observation", content: "ZenBusiness Banking closed on November 30, 2026 with an empty account." },
  { key: "f-caps", kind: "observation", content: "Sam's session caps were lifted on December 5 by Dip's ruling." },
];
export const SUPERSESSION_SCENARIOS: SupersessionScenario[] = [
  { name: "approval pack, patched", mode: "patched", oldFact: "The JAKS approval pack for Week 13 goes to John only.", newFact: "The JAKS approval pack for Week 13 goes to Allen and John.", query: "who receives the JAKS approval pack" },
  { name: "approval pack, unpatched", mode: "unpatched", oldFact: "The JAKS approval pack for Week 13 goes to John only.", newFact: "The JAKS approval pack for Week 13 goes to Allen and John.", query: "who receives the JAKS approval pack" },
  { name: "phone number, patched", mode: "patched", oldFact: "Second Shift's business phone number is 813-555-0100.", newFact: "Second Shift's business phone number is 813-368-8602, published in the marketing footer.", query: "Second Shift business phone number" },
  { name: "phone number, unpatched", mode: "unpatched", oldFact: "Second Shift's business phone number is 813-555-0100.", newFact: "Second Shift's business phone number is 813-368-8602, published in the marketing footer.", query: "Second Shift business phone number" },
];

/** The merged message-relevant hit list. Since Memory V2
 *  (Lane H) the merge itself is production code
 *  (mergeRecallHits in recall.ts: keyword order kept,
 *  semantic hits appended, the freshness pass over the
 *  pool, capped at 5), so this harness calls the shipped
 *  merge instead of replicating it - the numbers describe
 *  the path buildRecallBlock runs, by construction. The
 *  Lane B baseline numbers were taken with the merge
 *  replicated verbatim from the pre-V2 buildRecallBlock;
 *  the two merges differ only by the freshness pass. */
export function mergedHits(store: MemoryStore, root: string, message: string, opts?: RecallHitOptions): { merged: MemoryRecord[]; keyword: MemoryRecord[]; semantic: MemoryRecord[] } {
  const terms = recallTerms(message);
  if (!terms.length) return { merged: [], keyword: [], semantic: [] };
  const keyword = searchRecallHits(root, "sam", store, terms.join(" OR "), SCOPES, undefined, opts);
  const semantic = semanticRecallHits(store, message, SCOPES, 5, opts);
  const poolIds = [...keyword, ...semantic].map(r => r.id);
  const sequences = poolIds.length > 1 ? store.sequences(poolIds) : new Map<string, number>();
  const merged = mergeRecallHits(keyword, semantic, sequences);
  return { merged, keyword, semantic };
}

interface Row {
  q: string; category: Category; targets: string[];
  hit1: boolean; hit5: boolean; kwHit5: boolean; semHit5: boolean;
  falsePositives: number; ms: number; topKeys: string[];
}

function pct(n: number, d: number): string { return d === 0 ? "n/a" : (100 * n / d).toFixed(1) + "%"; }

function main(): void {
  const root = mkdtempSync(join(tmpdir(), "sam-membench-"));
  try {
    const store = new MemoryStore(join(root, ".sam", "missions.db"));
    const keyOf = new Map<string, string>();
    try {
      for (const fact of FACTS) {
        const rec = store.add({ kind: fact.kind, content: fact.content, source: fact.source ?? "bench", scope: "core", aliases: fact.aliases });
        keyOf.set(rec.id, fact.key);
      }
      // One warm-up pass over every query before measuring, so
      // latency reflects the steady state, not first-touch JIT
      // and FTS page-cache costs. Recall results are taken from
      // the measured pass (the path is deterministic).
      for (const query of [...QUERIES, ...SESSION_QUERIES]) mergedHits(store, root, query.q);
      const run = (queries: Query[], opts?: RecallHitOptions): Row[] => queries.map(query => {
        const start = performance.now();
        const { merged, keyword, semantic } = mergedHits(store, root, query.q, opts);
        const ms = performance.now() - start;
        const keys = merged.map(r => keyOf.get(r.id) ?? "?");
        const inTop = (list: MemoryRecord[], n: number): boolean =>
          list.slice(0, n).some(r => query.targets.includes(keyOf.get(r.id) ?? ""));
        return {
          q: query.q, category: query.category, targets: query.targets,
          hit1: query.targets.length > 0 && inTop(merged, 1),
          hit5: query.targets.length > 0 && inTop(merged, 5),
          kwHit5: query.targets.length > 0 && inTop(keyword, 5),
          semHit5: query.targets.length > 0 && inTop(semantic, 5),
          falsePositives: query.targets.length === 0 ? merged.length : 0,
          ms, topKeys: keys,
        };
      });
      const rows = run(QUERIES);
      const sessionRows = run(SESSION_QUERIES);

      const positives = rows.filter(r => r.targets.length > 0);
      const negatives = rows.filter(r => r.targets.length === 0);
      const lat = rows.map(r => r.ms).sort((a, b) => a - b);
      const latMean = lat.reduce((a, b) => a + b, 0) / lat.length;
      const latP50 = lat[Math.floor(lat.length * 0.5)] ?? 0;
      const latP95 = lat[Math.floor(lat.length * 0.95)] ?? 0;
      const latMax = lat[lat.length - 1] ?? 0;

      console.log("SAM MEMORY BENCHMARK - current retrieval (this branch's shipped path)");
      console.log("Corpus: " + FACTS.length + " planted facts | Queries: " + QUERIES.length + " scored + " + SESSION_QUERIES.length + " session + " + SUPERSESSION_SCENARIOS.length + " supersession scenarios");
      console.log("");
      const cats: Category[] = ["exact", "paraphrase", "folded", "negative"];
      const summary: Record<string, unknown> = {};
      for (const cat of cats) {
        const inCat = rows.filter(r => r.category === cat);
        if (cat === "negative") {
          const clean = inCat.filter(r => r.falsePositives === 0).length;
          const fps = inCat.reduce((a, r) => a + r.falsePositives, 0);
          console.log("negative   n=" + inCat.length + "  precision (empty top 5) " + pct(clean, inCat.length) + "  false-positive records shown: " + fps);
          summary[cat] = { n: inCat.length, precisionEmpty: clean / inCat.length, falsePositives: fps };
        } else {
          const r1 = inCat.filter(r => r.hit1).length;
          const r5 = inCat.filter(r => r.hit5).length;
          const kw = inCat.filter(r => r.kwHit5).length;
          const sem = inCat.filter(r => r.semHit5).length;
          console.log(cat.padEnd(10) + " n=" + inCat.length + "  recall@1 " + pct(r1, inCat.length) + "  recall@5 " + pct(r5, inCat.length) + "  (keyword-only @5 " + pct(kw, inCat.length) + ", semantic-only @5 " + pct(sem, inCat.length) + ")");
          summary[cat] = { n: inCat.length, recall1: r1 / inCat.length, recall5: r5 / inCat.length, keywordRecall5: kw / inCat.length, semanticRecall5: sem / inCat.length };
        }
      }
      const r1 = positives.filter(r => r.hit1).length;
      const r5 = positives.filter(r => r.hit5).length;
      console.log("OVERALL positive n=" + positives.length + "  recall@1 " + pct(r1, positives.length) + "  recall@5 " + pct(r5, positives.length));
      console.log("Latency per query (merged path): mean " + latMean.toFixed(2) + "ms  p50 " + latP50.toFixed(2) + "ms  p95 " + latP95.toFixed(2) + "ms  max " + latMax.toFixed(2) + "ms");
      console.log("");
      console.log("Per-query detail:");
      for (const r of rows) {
        const verdict = r.targets.length === 0
          ? (r.falsePositives === 0 ? "CLEAN" : "FALSE-POSITIVE x" + r.falsePositives)
          : (r.hit1 ? "HIT@1" : r.hit5 ? "HIT@5" : "MISS");
        console.log("  [" + r.category + "] " + verdict.padEnd(18) + " " + r.ms.toFixed(2) + "ms  \"" + r.q + "\" -> [" + r.topKeys.join(", ") + "]");
      }
      const sHit5 = sessionRows.filter(r => r.hit5).length;
      console.log("");
      console.log("session    n=" + sessionRows.length + "  topic recall@5 " + pct(sHit5, sessionRows.length) + "  (episode records are excluded from this path by design; they ride the 2-newest recency section instead)");
      for (const r of sessionRows) {
        console.log("  " + (r.hit5 ? "SURFACED (unexpected)" : "EXCLUDED as designed") + "  \"" + r.q + "\" -> [" + r.topKeys.join(", ") + "]");
      }
      summary["session"] = { n: sessionRows.length, topicRecall5: sHit5 / sessionRows.length };

      // Episodes opt-in path (Memory V2, Lane H): the same
      // corpus and queries with episode records allowed
      // into the topic path (includeEpisodes), reported as
      // its own block - the default run above is the
      // shipped default and remains the bar's subject;
      // this block prices the opt-in honestly, including
      // whatever it costs the other categories.
      console.log("");
      console.log("Episodes opt-in path (includeEpisodes: episode records compete in the topic path):");
      const optIn: Record<string, unknown> = {};
      const optRows = run(QUERIES, { includeEpisodes: true });
      for (const cat of cats) {
        const inCat = optRows.filter(r => r.category === cat);
        if (cat === "negative") {
          const clean = inCat.filter(r => r.falsePositives === 0).length;
          const fps = inCat.reduce((a, r) => a + r.falsePositives, 0);
          console.log("  negative   n=" + inCat.length + "  precision (empty top 5) " + pct(clean, inCat.length) + "  false-positive records shown: " + fps);
          optIn[cat] = { n: inCat.length, precisionEmpty: clean / inCat.length, falsePositives: fps };
        } else {
          const cr1 = inCat.filter(r => r.hit1).length;
          const cr5 = inCat.filter(r => r.hit5).length;
          console.log("  " + cat.padEnd(10) + " n=" + inCat.length + "  recall@1 " + pct(cr1, inCat.length) + "  recall@5 " + pct(cr5, inCat.length));
          optIn[cat] = { n: inCat.length, recall1: cr1 / inCat.length, recall5: cr5 / inCat.length };
        }
      }
      const optPositives = optRows.filter(r => r.targets.length > 0);
      const oR1 = optPositives.filter(r => r.hit1).length;
      const oR5 = optPositives.filter(r => r.hit5).length;
      console.log("  OVERALL positive n=" + optPositives.length + "  recall@1 " + pct(oR1, optPositives.length) + "  recall@5 " + pct(oR5, optPositives.length));
      optIn["overall"] = { positives: optPositives.length, recall1: oR1 / optPositives.length, recall5: oR5 / optPositives.length };
      const optSessionRows = run(SESSION_QUERIES, { includeEpisodes: true });
      const osHit5 = optSessionRows.filter(r => r.hit5).length;
      console.log("  session    n=" + optSessionRows.length + "  topic recall@5 " + pct(osHit5, optSessionRows.length));
      for (const r of optSessionRows) {
        console.log("    " + (r.hit5 ? "SURFACED" : "MISSED") + "  \"" + r.q + "\" -> [" + r.topKeys.join(", ") + "]");
      }
      optIn["session"] = { n: optSessionRows.length, topicRecall5: osHit5 / optSessionRows.length };
      summary["episodesOptIn"] = optIn;

      // Supersession scenarios, each in its own scratch store.
      console.log("");
      console.log("Supersession scenarios:");
      let supPassed = 0;
      const supDetail: Record<string, boolean> = {};
      for (const scenario of SUPERSESSION_SCENARIOS) {
        const sRoot = mkdtempSync(join(tmpdir(), "sam-membench-sup-"));
        try {
          const sStore = new MemoryStore(join(sRoot, ".sam", "missions.db"));
          try {
            for (const filler of SUPERSESSION_FILLERS) sStore.add({ kind: filler.kind, content: filler.content, source: "bench", scope: "core" });
            const oldRec = sStore.add({ kind: "observation", content: scenario.oldFact, source: "bench", scope: "core" });
            if (scenario.mode === "patched") sStore.archive(oldRec.id);
            const newRec = sStore.add({ kind: "observation", content: scenario.newFact, source: "bench", scope: "core" });
            const { merged } = mergedHits(sStore, sRoot, scenario.query);
            const ids = merged.map(r => r.id);
            const newPos = ids.indexOf(newRec.id);
            const oldPos = ids.indexOf(oldRec.id);
            const passed = scenario.mode === "patched"
              ? (newPos >= 0 && oldPos === -1)
              : (newPos >= 0 && (oldPos === -1 || newPos < oldPos));
            if (passed) supPassed += 1;
            supDetail[scenario.name] = passed;
            console.log("  " + (passed ? "PASS" : "FAIL") + "  [" + scenario.mode + "] " + scenario.name + ": new at " + (newPos === -1 ? "absent" : "#" + (newPos + 1)) + ", old at " + (oldPos === -1 ? "absent" : "#" + (oldPos + 1)));
          } finally { sStore.close(); }
        } finally { rmSync(sRoot, { recursive: true, force: true }); }
      }
      console.log("supersession accuracy: " + pct(supPassed, SUPERSESSION_SCENARIOS.length) + " (" + supPassed + "/" + SUPERSESSION_SCENARIOS.length + ")");
      summary["supersession"] = { n: SUPERSESSION_SCENARIOS.length, passed: supPassed, accuracy: supPassed / SUPERSESSION_SCENARIOS.length, detail: supDetail };

      summary["overall"] = { positives: positives.length, recall1: r1 / positives.length, recall5: r5 / positives.length };
      summary["latencyMs"] = { mean: latMean, p50: latP50, p95: latP95, max: latMax };
      console.log("");
      console.log("JSON " + JSON.stringify(summary));
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
