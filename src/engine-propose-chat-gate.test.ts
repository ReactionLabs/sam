import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore, chatEngineProposeBlocker, findChatForEnginePropose } from "./chats.js";
import { listActions, proposeAction } from "./actions.js";
import { setCodeRoot } from "./code.js";
import { installFakeEngine } from "./fake-engine.js";

// The chat gate for the engine propose --chat stamp
// door (refusal-class sweep, 2026-12-01): `sam engine
// propose` gates its acting profile through
// engineProfileBlocker, but its --chat option (a
// required option on this door) passed the raw id
// straight into proposeAction, which stamps
// input.chatId unchecked - so a phantom chat id, or a
// real chat id typed folded (upper-case, or without
// its hyphens), was stamped verbatim onto a pending
// engine card, exit 0 (scratch proof 2026-12-01:
// --chat nosuchchat and the folded form of a planted
// chat both proposed, both stamped as typed). Every
// read door matches the exact id (chatView, the
// actions list --chat filter, the dashboard card
// thread), so a phantom stamp orphans the card from
// every chat - it waits on the ONE gate with no
// thread to render in, and on approval the engine run
// it queues reports back into a chat that does not
// exist - and a folded stamp silently detaches the
// card from the very chat it was proposed for, at the
// door whose sibling engine list --chat refuses to
// even read under those forms. The CLI door now
// resolves a GIVEN --chat FIRST through
// chatEngineProposeBlocker / findChatForEnginePropose
// in chats.ts (the chat registry ONE source the show,
// read, send, relay, actions list, actions propose,
// and engine list doors ride) and rides only the
// resolved canonical id into the stamp. proposeAction
// keeps its permissive contract for internal callers
// (the chat tool, corrections, notes, the coding /
// engine push doors, and the reproposal seam name
// their chat by construction from a registry record;
// the engine push door in particular carries a stored
// task's chatId). Writer-set grading: every stored
// chatId on an existing card was stamped by one of
// those by-construction callers or by a CLI propose
// door itself, and chats are never deleted, so gating
// a GIVEN --chat phantoms out no stored card; the
// unfiltered gate list still shows every card.

function fresh(): { root: string; plainId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-engine-propose-chat-gate-"));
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
  return { root, plainId, archivedId };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { encoding: "utf8" }).trim();
}

// An engine-kind card can only be proposed where an
// engine run could execute (validateEngineDetail reads
// the code root and the engine binary), so the stamp
// tests ride the engine-propose-profile-gate fixture
// shape: a git project as code root, a fake engine
// binary, and a chat planted in the same home.
function engineFixture(): { base: string; sam: string; chatId: string; cleanup(): void } {
  const base = mkdtempSync(join(tmpdir(), "sam-engine-propose-chat-gate-engine-"));
  const sam = join(base, "home");
  const proj = join(base, "proj");
  const binDir = join(base, "bin");
  mkdirSync(sam, { recursive: true });
  mkdirSync(proj, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(proj, "package.json"), JSON.stringify({ name: "proj", scripts: { build: "node -e \"process.exit(0)\"", test: "node -e \"process.exit(0)\"" } }));
  writeFileSync(join(proj, "tracked.txt"), "original\n");
  git(proj, "init", "-q");
  git(proj, "add", "package.json", "tracked.txt");
  git(proj, "commit", "-q", "-m", "initial");
  const fake = installFakeEngine(binDir, { workFile: join(base, "engine-work.mjs"), projectDir: proj });
  const prev = process.env.SAM_ENGINE_BIN;
  process.env.SAM_ENGINE_BIN = fake;
  setCodeRoot(sam, proj);
  const db = new ChatStore(sam);
  let chatId = "";
  try { chatId = db.create("Desk", null).id; } finally { db.close(); }
  return {
    base, sam, chatId,
    cleanup() {
      if (prev === undefined) delete process.env.SAM_ENGINE_BIN; else process.env.SAM_ENGINE_BIN = prev;
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test("engine propose chat gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, archivedId } = fresh();
  try {
    assert.equal(chatEngineProposeBlocker(root, plainId), null);
    assert.equal(chatEngineProposeBlocker(root, archivedId), null);
    assert.equal(findChatForEnginePropose(root, plainId).id, plainId);
    assert.equal(findChatForEnginePropose(root, archivedId).id, archivedId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("engine propose chat gate: an unknown id names the registry and never a title or a message", () => {
  const { root } = fresh();
  try {
    const refusal = chatEngineProposeBlocker(root, "nosuchchat");
    assert.equal(refusal, "Unknown chat \"nosuchchat\". Chats: " + fullRegistry(root));
    assert.ok(!refusal!.includes("secret plain title"));
    assert.ok(!refusal!.includes("secret message content"));
    assert.throws(() => findChatForEnginePropose(root, "nosuchchat"), /Unknown chat "nosuchchat"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("engine propose chat gate: a folded real id refuses with the fold correction", () => {
  const { root, plainId } = fresh();
  try {
    const folded = plainId.replace(/-/g, "").toUpperCase();
    assert.equal(
      chatEngineProposeBlocker(root, folded),
      "Unknown chat \"" + folded + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + plainId + "\"?",
    );
    assert.throws(() => findChatForEnginePropose(root, folded), new RegExp("Did you mean \"" + plainId + "\""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("engine propose chat gate: an empty registry reads none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-engine-propose-chat-gate-"));
  try {
    assert.equal(chatEngineProposeBlocker(root, "nosuchchat"), "Unknown chat \"nosuchchat\". Chats: none");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("engine propose chat gate: the resolved id is the id the stamp rides", () => {
  const f = engineFixture();
  try {
    const resolved = findChatForEnginePropose(f.sam, f.chatId);
    const card = proposeAction(f.sam, { actor: "sam", kind: "engine", title: "Engine run: Add a hello file", detail: JSON.stringify({ task: "Add a hello file" }), chatId: resolved.id });
    assert.equal(card.chatId, f.chatId);
    assert.equal(card.kind, "engine");
    assert.equal(card.status, "pending");
    const listed = listActions(f.sam).filter(a => a.id === card.id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].chatId, f.chatId);
  } finally { f.cleanup(); }
});

test("engine propose chat gate: proposeAction keeps its permissive contract for internal callers", () => {
  const f = engineFixture();
  try {
    // Internal callers name their chat by construction;
    // the seam itself does not resolve, by design - the
    // gate lives at the CLI door.
    const card = proposeAction(f.sam, { actor: "sam", kind: "engine", title: "Engine run: Add a hello file", detail: JSON.stringify({ task: "Add a hello file" }), chatId: f.chatId });
    assert.equal(card.chatId, f.chatId);
    assert.equal(listActions(f.sam).filter(a => a.chatId === f.chatId).length, 1);
  } finally { f.cleanup(); }
});
