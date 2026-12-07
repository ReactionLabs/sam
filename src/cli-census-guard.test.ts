import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The CLI census guard (refusal-class sweep closure,
// 2026-12-02): the refusal census gated every CLI door
// that resolves a registry-class value - an id, a name,
// a profile, a chat, a channel, a mission code, a kind,
// a route, a state - through a registry gate, one door
// per hourly run over weeks, and every door was found
// by a human re-scan. Nothing mechanical stopped the
// NEXT door from shipping ungated and waiting for a
// scan to notice. This guard is that stop: it extracts
// the registry-class door set from src/cli.ts on every
// suite run (the same extraction the closing scan ran:
// command definitions in source order, each door's
// segment running to the next command definition, a
// value registry-class when its argument placeholder
// or option name is in the sets below) and fails,
// naming the door and its values, when a door carries
// a registry-class value with no classification in
// CLASSIFIED, or when a classification names a door
// that no longer carries one. CLASSIFIED is the census
// record: "gated" (every registry-class value resolves
// through a registry gate, in the door or its ONE-source
// helper - each backed by its own *-gate test), or a
// create / path / fact / mixed / policy entry stating
// why the value is not a registry read. Widening the
// value sets below is a census act: a new placeholder
// or option name joins only with its doors classified
// in the same change. The guard reads the CLI source
// the way program-version-gate does; it spawns nothing
// and touches no store.

const REGISTRY_ARGUMENTS = new Set([
  "id", "idOrName", "name", "profile", "chat", "chatId", "chat-id",
  "actor", "channel", "member", "members", "connector", "mission",
  "code", "parent", "section", "sandbox", "role", "kind", "route",
  "state", "status", "mode", "adapter", "tool", "tools", "file",
  "jobId", "job-id", "task-id", "lease-id", "operative-id", "item",
  "ref", "provider", "lead", "agent", "from", "to",
]);

const REGISTRY_OPTIONS = new Set([
  "profile", "chat", "actor", "channel", "connector", "mission",
  "section", "sandbox", "parent", "supersedes", "after", "kind",
  "route", "state", "lead", "tools", "fix", "at-version",
  "vault-key", "agent",
]);

type CensusDoor = { key: string; values: string[] };

function censusDoors(src: string): CensusDoor[] {
  const re = /([A-Za-z_$][\w$]*)\.command\("([^"]+)"/g;
  const found: { group: string; name: string; at: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) found.push({ group: m[1], name: m[2], at: m.index });
  const doors: CensusDoor[] = [];
  for (let i = 0; i < found.length; i++) {
    const seg = src.slice(found[i].at, i + 1 < found.length ? found[i + 1].at : src.length);
    const args = [...seg.matchAll(/\.argument\("([<\[])([^\]>"]+)/g)].map((x) => x[2].replace(/\.\.\.$/, ""));
    const opts = [...seg.matchAll(/\.(?:requiredOption|option)\("(--[a-z-]+)/g)].map((x) => x[1].slice(2));
    const values = [
      ...args.filter((a) => REGISTRY_ARGUMENTS.has(a)),
      ...opts.filter((o) => REGISTRY_OPTIONS.has(o)).map((o) => "--" + o),
    ];
    if (values.length) doors.push({ key: found[i].group + ":" + found[i].name, values: [...new Set(values)] });
  }
  return doors;
}

const CLASSIFIED: Record<string, string> = {
  "actCmd:approve": "gated",
  "actCmd:list": "gated",
  "actCmd:propose": "gated",
  "actCmd:reject": "gated",
  "actCmd:set-mode": "gated",
  "agentCmd:add-fallback": "gated",
  "agentCmd:clear-fallbacks": "gated",
  "agentCmd:fallbacks": "gated",
  "agentCmd:set-connector": "gated",
  "agentCmd:set-instructions": "gated",
  "agentCmd:set-model": "gated",
  "agentCmd:set-provider": "gated",
  "approval:inspect": "gated",
  "approval:list": "gated",
  "approval:request": "gated",
  "artifactCmd:create": "gated",
  "artifactCmd:list": "gated",
  "artifactCmd:show": "gated",
  "artifactCmd:update": "gated",
  "artifactCmd:versions": "gated",
  "assignment:active": "gated",
  "assignment:claim": "mixed: operative-id gated; <task-id> is an opaque work identifier the lease records, not a SAM registry the lease store owns",
  "assignment:finish": "gated",
  "assignment:renew": "gated",
  "bgCmd:handoff": "gated",
  "bgCmd:list": "gated",
  "briefCmd:install": "gated",
  "channelCmd:add": "mixed: profile gated; <name> is the new channel's own name, written by this door",
  "channelCmd:add-discord": "mixed: profile gated; <name> is the new channel's own name, written by this door",
  "channelCmd:add-webhook": "mixed: profile gated; <name> is the new channel's own name, written by this door",
  "channelCmd:bind": "gated",
  "channelCmd:owners": "gated",
  "channelCmd:pair": "gated",
  "channelCmd:redeem": "mixed: idOrName gated; <code> is a presented pairing secret, verified against its stored hash, never resolved against a registry",
  "channelCmd:remove": "gated",
  "channelCmd:resolve": "gated",
  "channelCmd:unbind": "gated",
  "chats:archive": "gated",
  "chats:branch": "gated",
  "chats:event": "gated",
  "chats:managed": "gated",
  "chats:new": "gated",
  "chats:organize": "gated",
  "chats:pin": "gated",
  "chats:react": "gated",
  "chats:read": "gated",
  "chats:rename": "gated",
  "chats:resend": "gated",
  "chats:reset": "gated",
  "chats:resume": "gated",
  "chats:search": "gated",
  "chats:send": "gated",
  "chats:show": "gated",
  "chats:unarchive": "gated",
  "chats:unpin": "gated",
  "code:python": "gated",
  "code:run": "gated",
  "code:sandbox-create": "gated",
  "code:sandbox-destroy": "gated",
  "code:sandbox-pip": "gated",
  "code:sandbox-write": "gated",
  "code:spec": "gated",
  "codingCmd:list": "gated",
  "codingCmd:push": "gated",
  "codingCmd:queue": "gated",
  "compCmd:run": "gated",
  "compCmd:show": "gated",
  "config:sections": "gated",
  "config:wizard": "gated",
  "contactCmd:remove": "gated",
  "contactCmd:set": "create: create-or-update by design; <name> is the entry's own name, written by this door",
  "contactCmd:show": "gated",
  "corrCmd:check": "gated",
  "delCmd:list": "gated",
  "delegateCmd:cancel": "gated",
  "delegateCmd:status": "gated",
  "doctorCmd:run": "gated",
  "draftCmd:create": "gated",
  "draftCmd:remove": "gated",
  "draftCmd:show": "gated",
  "edits:reject": "gated",
  "edits:review": "gated",
  "edits:review-ai": "gated",
  "engineCmd:list": "gated",
  "engineCmd:propose": "gated",
  "engineCmd:provider": "gated",
  "engineCmd:push": "gated",
  "engineCmd:queue": "gated",
  "epCmd:list": "gated",
  "eventCmd:accept": "gated",
  "eventCmd:bind": "mixed: profile gated; <name> is the new binding's own name, written by this door",
  "eventCmd:unbind": "gated",
  "filesCmd:clear": "gated",
  "filesCmd:list": "gated",
  "filesCmd:set": "gated",
  "filesCmd:show": "gated",
  "hbCmd:add": "mixed: profile and --channel gated; <name> is the new job's own name, written by this door",
  "hbCmd:remove": "gated",
  "hbCmd:schedule": "mixed: profile and --channel gated; <name> is the new job's own name, written by this door",
  "linkCmd:add": "gated",
  "linkCmd:create": "mixed: members gated inside createLink; <name> is the new group's own name, written by this door",
  "linkCmd:delete": "gated",
  "linkCmd:remove": "gated",
  "linkCmd:talk": "gated",
  "loopCmd:close": "gated",
  "loopCmd:list": "gated",
  "loopCmd:open": "gated",
  "loops:inspect": "gated",
  "mcp:authorize": "policy: a deny-by-default policy evaluation of an arbitrary tool name, not a registry read",
  "mcpGrantCmd:create": "mixed: profile gated through actionProfileBlocker and --tools gated against the server tool registry inside createMcpServerGrant; <name> is the new grant's own name, written by this door",
  "mcpGrantCmd:revoke": "gated",
  "mcpGrantCmd:tools": "gated",
  "pinsCmd:clear": "gated",
  "pinsCmd:list": "gated",
  "pinsCmd:set": "gated",
  "memory:add": "gated",
  "memory:aliases": "gated",
  "memory:archive": "gated",
  "memory:list": "gated",
  "memory:suppress": "gated",
  "memory:suppressions": "gated",
  "memory:unsuppress": "gated",
  "miniCmd:door": "gated",
  "miniCmd:door-off": "gated",
  "miniCmd:remove": "gated",
  "miniCmd:spawn": "mixed: --connector gated; <name> is the new mini's own name, written by this door",
  "mission:inspect": "gated",
  "mission:transition": "gated",
  "noteCmd:classify": "gated",
  "noteCmd:patch": "gated",
  "noteCmd:save": "gated",
  "operative:heartbeat": "gated",
  "operative:register": "create: name, adapter, and capabilities are written by this door; the adapter is an extensible runtime label, identifier-validated at the seam",
  "operative:state": "gated",
  "orch:show": "gated",
  "parallelCmd:list": "gated",
  "parallelCmd:push": "gated",
  "parallelCmd:queue": "gated",
  "parallelCmd:show": "gated",
  "prefCmd:add": "gated",
  "prefCmd:list": "gated",
  "prefCmd:revoke": "gated",
  "program:activity": "mixed: --actor gated; --kind is a deliberate open ledger kind (every recordActivity caller writes its own kind; no closed vocabulary exists to resolve against)",
  "program:delegate": "gated",
  "program:discord-post": "gated",
  "program:image": "path: <file> is a filesystem path; a missing file fails honestly, no registry is read",
  "program:pair": "mixed: --profile and --vault-key gated; <name> is the new connector's own name, written by this door",
  "program:relay": "mixed: --chat and --profile gated; --route is a provider:model call spec (a provider fact), not a registry read",
  "program:telegram-bridge": "gated",
  "program:tui": "gated",
  "program:webhook-serve": "gated",
  "providersCmd:add": "create: <id> is the new provider's own id, written by this door",
  "providersCmd:remove": "gated",
  "reach:call": "gated",
  "researchCmd:list": "gated",
  "researchCmd:resume": "mixed: id gated; --channel resolves through runReach's own reachChannelBlocker when the resume actually gathers (a terminal run gathers nothing and reads no channel)",
  "researchCmd:show": "gated",
  "researchCmd:start": "gated",
  "reviewCmd:show": "gated",
  "schedules:add": "create: <name> is the new schedule's own name, written by this door",
  "selfWorkCmd:install": "gated",
  "skills:allow": "gated",
  "skills:allow-clear": "gated",
  "skills:allowlist": "gated",
  "skills:author": "create: <name> is the new skill's own name, written by this door",
  "skills:install": "gated",
  "skills:propose": "gated",
  "skills:read": "gated",
  "skills:remove": "gated",
  "skills:show": "gated",
  "subagentCmd:cancel": "gated",
  "subagentCmd:list": "gated",
  "subagentCmd:spawn": "gated",
  "subagentCmd:status": "gated",
  "task:add": "gated",
  "task:list": "gated",
  "task:result": "gated",
  "task:run-offline": "gated",
  "taskBatteryCmd:show": "gated",
  "teamMembers:add": "gated",
  "teamMembers:remove": "gated",
  "teams:run": "gated",
  "testRuns:request": "gated",
  "usageCmd:context": "gated",
  "usageCmd:summary": "gated",
  "vaultCmd:remove": "gated",
  "vaultCmd:set": "create: <name> is the new credential's own name, written by this door",};

const CLASSIFICATION_KINDS = ["gated", "create", "path", "fact", "mixed", "policy"];

function cliSource(): string {
  return readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
}

test("cli census guard: every registry-class door in cli.ts is classified", () => {
  const doors = censusDoors(cliSource());
  const unclassified = doors.filter((d) => !(d.key in CLASSIFIED));
  assert.deepEqual(
    unclassified.map((d) => d.key + " [" + d.values.join(", ") + "]"),
    [],
    "a CLI door carries a registry-class value with no census classification: gate it through a registry gate, or classify it in CLASSIFIED with its reason",
  );
});

test("cli census guard: no classification names a door that no longer carries a registry-class value", () => {
  const keys = new Set(censusDoors(cliSource()).map((d) => d.key));
  const stale = Object.keys(CLASSIFIED).filter((k) => !keys.has(k));
  assert.deepEqual(stale, [], "a census classification names a door that no longer exists or no longer carries a registry-class value: remove or re-grade it");
});

test("cli census guard: every classification carries a known kind", () => {
  for (const [key, value] of Object.entries(CLASSIFIED)) {
    const kind = value.split(":")[0];
    assert.ok(CLASSIFICATION_KINDS.includes(kind), key + " has unknown census kind " + JSON.stringify(kind));
    if (kind !== "gated") assert.ok(value.length > kind.length + 10, key + " must state why its value is not a registry read");
  }
});

test("cli census guard: the extraction itself sees the known door families", () => {
  const keys = new Set(censusDoors(cliSource()).map((d) => d.key));
  for (const known of ["chats:show", "assignment:renew", "operative:state", "task:result", "loops:inspect", "reviewCmd:show", "noteCmd:patch", "subagentCmd:spawn", "usageCmd:summary", "mission:inspect"]) {
    assert.ok(keys.has(known), "census extraction lost " + known + " - the extraction, not the door, is broken");
  }
  assert.ok(keys.size >= 150, "census extraction saw only " + keys.size + " registry-class doors - the extraction, not the census, is broken");
});
