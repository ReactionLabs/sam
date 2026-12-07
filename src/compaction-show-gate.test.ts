import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { compactionShowBlocker, findChatForCompactionShow, getCompaction } from "./compaction.js";

// The compaction gate for the compaction show door:
// `sam compaction show <chat>` rode getCompaction
// directly with a raw id, so an unknown id printed
// {compacted:false} and exited 0 - indistinguishable
// from a real chat that has simply not folded yet - and
// a real COMPACTED chat's id typed folded (upper-case,
// or without its hyphens) printed the same
// {compacted:false}, affirmatively misreporting a folded
// chat as unfolded, at the door the owner uses to read
// back one chat's fold. The CLI door now resolves FIRST
// through compactionShowBlocker /
// findChatForCompactionShow, this door's names over the
// chat registry's ONE source (the chats show gate in
// chats.ts), so the doors can never drift: an exact chat
// id in ANY state reads no blocker (a registered chat
// with no fold yet legitimately reads compacted:false,
// and an archived chat's fold stays inspectable);
// anything else refuses with the value echoed and the
// chats named as the registry, each described ONLY by
// id, profile, and state (a chat's title, message
// content, and compaction summary never enter a
// refusal), plus a fold correction when exactly one
// chat id matches folded for case and separators.
// getCompaction keeps its null contract for internal
// callers - the seam stays permissive by design.

function fresh(): { root: string; plainId: string; foldedId: string; archivedId: string } {
  const root = mkdtempSync(join(tmpdir(), "sam-compaction-show-gate-"));
  const db = new ChatStore(root);
  let plainId = "";
  let foldedId = "";
  let archivedId = "";
  try {
    const plain = db.create("secret plain title", "second-shift");
    plainId = plain.id;
    db.add(plain.id, "user", "secret message content");
    const folded = db.create("secret folded title");
    foldedId = folded.id;
    db.setCompaction(folded.id, 27, "secret compaction summary");
    const archived = db.create("secret archived title");
    archivedId = archived.id;
    db.archive(archived.id, true);
  } finally { db.close(); }
  return { root, plainId, foldedId, archivedId };
}

function fullRegistry(root: string): string {
  const db = new ChatStore(root);
  try {
    return db.list({ includeArchived: true })
      .map(c => c.id + " (profile \"" + (c.agent_name ?? "sam") + "\", state \"" + (c.archived ? "archived" : "active") + "\")")
      .join(", ");
  } finally { db.close(); }
}

test("compaction show gate: an exact id reads no blocker and resolves in any state", () => {
  const { root, plainId, foldedId, archivedId } = fresh();
  try {
    assert.equal(compactionShowBlocker(root, plainId), null);
    assert.equal(findChatForCompactionShow(root, plainId).id, plainId);
    assert.equal(compactionShowBlocker(root, foldedId), null);
    assert.equal(findChatForCompactionShow(root, foldedId).id, foldedId);
    assert.equal(compactionShowBlocker(root, archivedId), null);
    const archived = findChatForCompactionShow(root, archivedId);
    assert.equal(archived.id, archivedId);
    assert.equal(archived.archived, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction show gate: an unknown id refuses naming the registry, described by id, profile, and state only", () => {
  const { root } = fresh();
  try {
    const blocker = compactionShowBlocker(root, "deadbeef-0000");
    assert.equal(blocker, "Unknown chat \"deadbeef-0000\". Chats: " + fullRegistry(root));
    assert.throws(() => findChatForCompactionShow(root, "deadbeef-0000"), new Error(blocker as string));
    assert.ok(!(blocker as string).includes("secret plain title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret folded title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret archived title"), "no title enters a refusal");
    assert.ok(!(blocker as string).includes("secret message"), "no message content enters a refusal");
    assert.ok(!(blocker as string).includes("secret compaction summary"), "no compaction summary enters a refusal");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction show gate: a folded id refuses with the fold correction", () => {
  const { root, foldedId } = fresh();
  try {
    const upper = foldedId.toUpperCase();
    const blocker = compactionShowBlocker(root, upper);
    assert.equal(blocker, "Unknown chat \"" + upper + "\". Chats: " + fullRegistry(root) + ". Did you mean \"" + foldedId + "\"?");
    assert.throws(() => findChatForCompactionShow(root, upper), new Error(blocker as string));
    const bare = foldedId.replace(/-/g, "");
    const bareBlocker = compactionShowBlocker(root, bare);
    assert.ok((bareBlocker as string).endsWith(". Did you mean \"" + foldedId + "\"?"), "separator-folded id corrects too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction show gate: the folded spelling of a compacted chat refuses instead of reporting compacted:false", () => {
  const { root, foldedId } = fresh();
  try {
    // The pre-gate door's worst shape: getCompaction on the
    // folded spelling returns null, which the old CLI printed
    // as compacted:false for a chat that HAS folded. The gate
    // refuses the folded spelling before that read can happen.
    assert.equal(getCompaction(root, foldedId.toUpperCase()), null, "the raw store seam still misses a folded id");
    assert.ok(getCompaction(root, foldedId), "the exact id reads the fold back");
    assert.notEqual(compactionShowBlocker(root, foldedId.toUpperCase()), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction show gate: an empty registry refuses naming none", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-compaction-show-gate-empty-"));
  try {
    assert.equal(compactionShowBlocker(root, "deadbeef-0000"), "Unknown chat \"deadbeef-0000\". Chats: none");
    assert.throws(() => findChatForCompactionShow(root, "deadbeef-0000"), /Unknown chat "deadbeef-0000"\. Chats: none/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction show gate: getCompaction keeps its null contract for internal callers", () => {
  const { root, plainId, foldedId } = fresh();
  try {
    assert.equal(getCompaction(root, "deadbeef-0000"), null, "null on a miss");
    assert.equal(getCompaction(root, foldedId.toUpperCase()), null, "null on a folded id");
    assert.equal(getCompaction(root, plainId), null, "null for a registered chat that has not folded");
    const record = getCompaction(root, foldedId);
    assert.ok(record && record.covered === 27, "the full record on an exact compacted id");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
