import { createHash } from "node:crypto";
import { join } from "node:path";
import { dashboardHtml } from "./dashboard-ui.js";
import { recentExecutionAuditLogs } from "./approved-test-runner.js";
import { MissionStore } from "./storage.js";
import { ChatStore, type ChatRecord } from "./chats.js";
import { recentSkillUse, lastSkillByChat } from "./skill-use.js";
import { discoverSkills, skillAllowlists } from "./skills.js";
import { listBindings } from "./bindings.js";
import { loadApprovalPolicy } from "./approval-policy.js";
import { codeSummary } from "./code.js";
import { codingSummary } from "./coding.js";
import { engineStatus } from "./engine.js";
import { parallelSummary } from "./parallel-coding.js";
import { engineConnectStatus } from "./engine-connect.js";
import { sensesStatus } from "./senses.js";
import { briefStatus } from "./brief.js";
import { unificationReport } from "./unification.js";
import { readSetupRecord } from "./config-wizard.js";
import { authStatus } from "./auth-status.js";
import { observabilityReport } from "./observability.js";
import { PreferenceStore } from "./preferences.js";
import { heartbeatJobs, heartbeatLog } from "./heartbeat.js";
import { minis } from "./minis.js";
import { doorEnabled, listDoors } from "./mini-door.js";
import { listDrafts } from "./drafts.js";
import { listArtifacts, type ArtifactSummary } from "./artifacts.js";
import { listContacts } from "./contacts.js";
import type { DoorGuardStats } from "./door-guard.js";
import { connectors, connectorCredentialPresent } from "./connectors.js";
import { channels } from "./channels.js";
import { installedSkills } from "./skill-registry.js";
import { listSubagents } from "./subagents.js";
import { teamStatus } from "./team-runtime.js";
import { listActions } from "./actions.js";
import { readActivity } from "./activity.js";
import { listBackgroundTasks } from "./background.js";
import { modelRoutingTable } from "./model-routing.js";
import { usageSummary, usageToday } from "./usage.js";
import { listCompactions } from "./compaction.js";
import { pairingStatus } from "./pairing.js";
import { authoredSkills, curatorFindings } from "./skill-author.js";
import { deliverySummary } from "./delivery-outbox.js";
import { listSchedules, readDashboardConfig } from "./dashboard.js";
import { standingSummary } from "./standing-files.js";
import { verificationStatus } from "./verification.js";
import { goldfishStatus } from "./goldfish.js";
import { sessionCaps, sessionUsageToday } from "./session-caps.js";
import { rateLimitStatus } from "./rate-limit.js";
import { dueLoops, openLoopCount } from "./loops.js";
import { readDeliveryLedger } from "./worthiness.js";
import { stackWatchStatus } from "./stack-watch.js";
import { readSelfAudit } from "./self-audit.js";
import { readPromptAudit } from "./prompt-audit.js";
import { readContextAudit } from "./context-audit.js";
import { readLoopAudit } from "./loop-audit.js";
import { readEvalBattery } from "./eval-battery.js";
import { answerJudgeSummary, type AnswerJudgeSummary } from "./answer-judge.js";
import { vaultStatus } from "./vault.js";
import { listBackups } from "./backup.js";
import { missionStatusFromPayload, type MissionDoctorInput } from "./mission-status.js";
import { readSelfWork, selfWorkFixViews } from "./self-work.js";

// One status payload (fix-list item 3). The dashboard route /api/status
// and the CLI overview used to build two objects: the route carried
// `actions` (every card) and the CLI carried `pendingActions` (pending
// only), and the rest of the keys had drifted the same way. Both
// surfaces call this function. `pendingActions` is the pending slice of
// the same `actions` array, so the two keys cannot diverge.

const EMPTY_DOOR_GUARD: DoorGuardStats = { probes: 0, blockedMessages: 0, rateLimited: 0, probeLockedUntil: null };

// Build id of the dashboard page this build ships. The status payload
// carries it on every door (API and CLI overview return the same payload)
// and the served page carries its own copy; when they differ the open page
// is running an old build and refreshes itself once through the stable
// door (Dip catch 2026-11-14: a fix shipped is not a fix received until
// the owner's already-open tab picks it up).
export const dashboardBuildId = createHash("sha256").update(dashboardHtml).digest("hex").slice(0, 12);

export interface StatusBuildOptions {
  /** The live dashboard process passes a recent doctor report so
   *  the Mission Status wall's doctor light is the real diagnosis;
   *  a surface with no report (the CLI overview) leaves the light
   *  amber - not run here - instead of inventing a green. */
  doctor?: MissionDoctorInput | null;
  activity?: { actor?: string; kind?: string };
  activityLimit?: number;
  /** The live dashboard process passes its abuse-guard counters.
   *  A process with no guard (the CLI) reports the zero counters. */
  doorGuard?: DoorGuardStats;
}

function agents(root: string) {
  const db = new ChatStore(root);
  try { return db.agents(); }
  finally { db.close(); }
}

export function buildStatusPayload(root: string, opts: StatusBuildOptions = {}) {
  const store = new MissionStore(join(root, ".sam", "missions.db"));
  let missions: Array<{ code: string; status: string; objective: string }>;
  try { missions = store.list().slice(0, 100).map(m => ({ code: m.code, status: m.status, objective: m.objective })); }
  finally { store.close(); }
  const chatStore = new ChatStore(root);
  let chats: Array<ChatRecord & { lastMessageAt: string | null; messageCount: number; lastSkill: unknown }>;
  let archivedChats: Array<ChatRecord & { lastMessageAt: string | null; messageCount: number; lastSkill: unknown }>;
  try {
    const act = new Map(chatStore.lastActivity().map(a => [a.chat_id, a] as const));
    const skillByChat = lastSkillByChat(root);
    const enrich = (c: ChatRecord) => ({ ...c, lastMessageAt: act.get(c.id)?.last_message_at ?? null, messageCount: act.get(c.id)?.messages ?? 0, lastSkill: skillByChat.get(c.id) ?? null });
    chats = chatStore.list().map(enrich);
    archivedChats = chatStore.list({ includeArchived: true }).filter(c => c.archived === 1).map(enrich);
  } finally { chatStore.close(); }
  const logs = recentExecutionAuditLogs(root);
  const prefStore = new PreferenceStore(root);
  let preferences: unknown;
  try { preferences = prefStore.list(); }
  finally { prefStore.close(); }
  const observability = observabilityReport(root);
  const actions = listActions(root);
  // Artifact summaries ride the status payload for the dashboard
  // library. The store ledgers its own artifact-failed line before
  // throwing, so a dead store degrades the library to empty here
  // instead of taking the whole status payload down with it.
  let artifacts: ArtifactSummary[] = [];
  try { artifacts = listArtifacts(root); } catch { /* ledgered in the store */ }
  const jobs = heartbeatJobs(root);
  const people = minis(root);
  const activityLimit = opts.activityLimit ?? 30;
  // The open-loop counts ride the status payload for the
  // dashboard loops panel. A misshapen stored loop dies
  // named at the reader (loops.ts, 2026-12-04 hourly run
  // 15:04 EST), so a corrupt row degrades the counts to zero
  // here instead of taking the whole status payload down
  // with it - the artifacts precedent above; the shape
  // failure is ledgered where the read is acted on (the
  // heartbeat tick's stage guard, recall's section guard),
  // not by this reporting read.
  let loops = { open: 0, due: 0 };
  try { loops = { open: openLoopCount(root), due: dueLoops(root).length }; } catch { /* graded at the reader, ledgered by the tick / recall guards */ }
  const payload = {
    ok: true,
    buildId: dashboardBuildId,
    at: new Date().toISOString(),
    missions,
    skills: discoverSkills(root),
    skillInstalled: installedSkills(root),
    schedules: listSchedules(root),
    chats,
    archivedChats,
    skillUse: recentSkillUse(root, 10),
    agents: agents(root),
    config: readDashboardConfig(root),
    connectors: connectors(root).map(c => ({ ...c, credentialPresent: connectorCredentialPresent(root, c) })),
    channels: channels(root).map(c => ({ ...c, credentialPresent: !!process.env[c.tokenEnv] })),
    preferences,
    heartbeatJobs: jobs,
    heartbeatLog: heartbeatLog(root, 8),
    minis: people.map(m => {
      const pStore = new PreferenceStore(root);
      let lawCount = 0;
      try { lawCount = pStore.lawsFor(m.name).length; }
      finally { pStore.close(); }
      return {
        ...m,
        door: doorEnabled(root, m.name),
        laws: lawCount,
        chats: chats.filter(c => c.agent_name === m.name).length,
        heartbeats: jobs.filter(j => j.profile === m.name).length,
      };
    }),
    actions,
    pendingActions: actions.filter(a => a.status === "pending"),
    subagents: listSubagents(root),
    team: teamStatus(root),
    background: listBackgroundTasks(root).slice(-20),
    doors: listDoors(root),
    doorGuard: opts.doorGuard ?? EMPTY_DOOR_GUARD,
    models: modelRoutingTable(),
    usage: usageSummary(root),
    usageToday: usageToday(root),
    // Security & readiness (Dip ruling 2026-11-15): the controls
    // Sam already has, stated from the stores themselves - vault
    // metadata only (names and purposes, never a value) and the
    // backup shelf (the workspace's backup folder, or one beside
    // it). A dead
    // store degrades its row to absent instead of taking the
    // payload down; the panel reads "not found" as itself.
    readiness: (() => {
      let vault: { held: number; names: string[] } = { held: 0, names: [] };
      try { const vs = vaultStatus(root); vault = { held: vs.credentials.length, names: vs.credentials.map(c => c.name) }; } catch { /* ledgered in the vault */ }
      let backups: { count: number; newest: { archive: string; created_at: string; bytes: number } | null } = { count: 0, newest: null };
      try {
        // The shelf the operator actually keeps: the workspace's own
        // backup folder first, then a backups folder beside the
        // workspace (the box layout: home and backups as siblings
        // under one root). An empty first shelf never masks real
        // archives sitting in the second.
        let shelf = listBackups(join(root, "backups"));
        if (!shelf.length) { try { shelf = listBackups(join(root, "..", "backups")); } catch { /* no sibling shelf */ } }
        const newest = shelf.length ? shelf[shelf.length - 1] : null;
        backups = { count: shelf.length, newest: newest ? { archive: newest.archive, created_at: newest.created_at, bytes: newest.bytes } : null };
      } catch { /* no shelf readable: the row says so */ }
      return { vault, backups };
    })(),
    drafts: listDrafts(root).slice(-20),
    artifacts,
    contacts: listContacts(root),
    compactions: listCompactions(root),
    pairing: pairingStatus(root),
    skillAuthored: authoredSkills(root),
    skillCurator: curatorFindings(root),
    deliveryOutbox: deliverySummary(root),
    bindings: listBindings(root),
    skillAllowlists: skillAllowlists(root),
    approvals: loadApprovalPolicy(root),
    code: codeSummary(root),
    coding: codingSummary(root),
    parallel: parallelSummary(root),
    engine: (() => { const s = engineStatus(root); const c = engineConnectStatus(root); return { ...s, connection: { route: c.route, provider: c.provider, connected: c.connected, stale: c.stale, record: c.connection, providers: c.providers } }; })(),
    senses: sensesStatus(),
    brief: briefStatus(root),
    selfAudit: readSelfAudit(root),
    promptAudit: readPromptAudit(root),
    contextAudit: readContextAudit(root),
    loopAudit: readLoopAudit(root),
    evalBattery: readEvalBattery(root),
    // The Q2 judge summary rides the status payload for the
    // dashboard Activity surface. The store ledgers its own
    // answer-judge-failed line before throwing, so a dead
    // ledger degrades this key to the empty summary instead of
    // taking the whole status payload down (the artifacts
    // precedent above).
    answerJudge: (() => { try { return answerJudgeSummary(root); } catch { const empty: AnswerJudgeSummary = { judged: 0, malformed: 0, meanOverall: null, byDimension: { answered: null, grounded: null, noInventedFacts: null, rightLength: null }, weakestDimension: null, verdicts: { strong: 0, mixed: 0, weak: 0 }, lastAt: null, latest: null }; return empty; } })(),
    vault: vaultStatus(root),
    selfWork: readSelfWork(root),
    selfWorkFixes: selfWorkFixViews(root),
    setup: readSetupRecord(root),
    auth: authStatus(root),
    stackWatch: stackWatchStatus(root),
    unification: unificationReport(root),
    activity: readActivity(root, activityLimit, opts.activity ?? {}),
    logs,
    observability,
    providerHealth: observability.providerHealth,
    spend: observability.spend,
    failures: observability.failures,
    people: people.map(m => m.name),
    standingFiles: standingSummary(root),
    verification: verificationStatus(root),
    goldfish: (() => { const g = goldfishStatus(root); return { state: g.state, verdict: g.latest?.verdict ?? null, uncoveredChanges: g.uncoveredChanges }; })(),
    sessionCaps: (() => { const caps = sessionCaps(); return { maxTurns: caps.maxTurns, maxTokens: caps.maxTokens, cappedToday: sessionUsageToday(root).filter(s => s.capped).map(s => s.chatId) }; })(),
    rateLimit: rateLimitStatus(root),
    loops,
    deliveries: (() => { const recent = readDeliveryLedger(root, 500); return { delivered: recent.filter(e => e.deliver).length, suppressed: recent.filter(e => !e.deliver).length }; })(),
  };
  // The Claudia Mission Status wall (Dip ruling 2026-11-19):
  // derived in mission-status.ts from this same payload, so the
  // wall can never disagree with the panels below it. The doctor
  // light rides opts.doctor - the dashboard passes its cached
  // real report, the CLI overview passes none and reads amber.
  const chatModel = (payload.auth?.routes ?? []).find(r => r.route === "chat")?.model ?? null;
  const modelUsage = chatModel ? (() => { const u = usageSummary(root, { model: chatModel }); return { calls: u.calls, lastAt: u.lastAt }; })() : null;
  const missionStatus = missionStatusFromPayload({ ...(payload as Parameters<typeof missionStatusFromPayload>[0]), modelUsage }, { doctor: opts.doctor ?? null });
  return { ...payload, missionStatus };
}
