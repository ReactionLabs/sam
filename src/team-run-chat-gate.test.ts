import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatTeamRunBlocker, findChatForTeamRun } from "./chats.js";
import { runResearchTeam } from "./team-runtime.js";
import type { ModelProvider } from "./model-conversation.js";

// The chat gate for the team run --chat door
// (refusal-class sweep, 2026-12-01): `sam team run`'s
// legacy research exchange passed --chat raw into
// runResearchTeam, behind the branch's model endpoint /
// SAM_MODEL / web-key checks, and the seam's only chat
// check is ChatStore.messages near its head, which
// throws the bare "Chat not found", the value not even
// echoed, naming no registry and offering no fold
// correction (scratch proof 2026-12-01: --chat
// nosuchchat and the upper-case hyphenless fold of a
// planted chat both exited 1 on that bare line once the
// model env was set, and with no model env the same bad
// id died even earlier on "Configure model endpoint and
// SAM_MODEL"). The CLI door now resolves --chat FIRST
// in the legacy branch (after the --chat/--objective/
// --live presence check, before the model checks and
// runResearchTeam) through chatTeamRunBlocker /
// findChatForTeamRun in chats.ts (the chat registry ONE
// source the show, read, send, relay, actions list,
// actions propose, engine propose, delegate, corrections
// check, background handoff, coding queue, engine
// queue, parallel queue, subagent spawn, and background
// list doors ride) and rides only the resolved
// canonical id into the exchange. runResearchTeam keeps
// its bare contract for internal callers.
// Writer-set grading: every chat an exchange ever ran
// into was named by its caller, and chats are never
// deleted, so gating --chat phantoms out no stored
// record; the unfiltered lists still show every record.

function fresh(): { root: string; plainId: string; archivedId: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "sam-team-run-chat-gate-"));
  const db = new ChatStore(root);
  let plainId = "";
  let archivedId = "";
  try {
    const plain = db.create("secret plain title", "second-shift");
    plainId = plain.id;
    db.add(plain.id, "user", "secret message content");
    const archived = db.create("secret archived title");
    archivedId = archived.id;
    db.add(archived.id, "user", "secret archived ask");
    db.archive(archived.id, true);
  } finally { db.close(); }
  return { root, plainId, archivedId, cleanup() { rmSync(root, { recursive: true, force: true }); } };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("team run chat gate: an exact id reads no blocker and resolves in any state", () => {
  const f = fresh();
  try {
    assert.equal(chatTeamRunBlocker(f.root, f.plainId), null);
    assert.equal(chatTeamRunBlocker(f.root, f.archivedId), null);
    assert.equal(findChatForTeamRun(f.root, f.plainId).id, f.plainId);
    assert.equal(findChatForTeamRun(f.root, f.archivedId).id, f.archivedId);
  } finally { f.cleanup(); }
});

test("team run chat gate: an unknown id names the registry and never a title or a message", () => {
  const f = fresh();
  try {
    const refusal = chatTeamRunBlocker(f.root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(f.root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForTeamRun(f.root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { f.cleanup(); }
});

test("team run chat gate: a folded real id refuses with the fold correction", () => {
  const f = fresh();
  try {
    const folded = f.plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatTeamRunBlocker(f.root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(f.root) + ". Did you mean \"" + f.plainId + "\"?",
    );
    assert.throws(() => findChatForTeamRun(f.root, folded), new RegExp("Did you mean \"" + f.plainId + "\""));
  } finally { f.cleanup(); }
});

test("team run chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-team-run-chat-gate-"));
  try {
    assert.equal(chatTeamRunBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("team run chat gate: runResearchTeam keeps its bare contract for internal callers", async () => {
  const f = fresh();
  try {
    await assert.rejects(
      runResearchTeam(f.root, "nosuchchat", "probe objective", [
        { name: "research", role: "Research specialist" },
        { name: "qa", role: "Critical QA reviewer" },
      ], {} as ModelProvider, "stub-model"),
      /^Error: Chat not found$/,
    );
    const db = new ChatStore(f.root);
    try {
      assert.equal(db.list({ includeArchived: true }).length, 2);
    } finally { db.close(); }
  } finally { f.cleanup(); }
});
