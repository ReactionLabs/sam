import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { linkExchange } from "./collab.js";
import { createLink, findLink, findLinkForTalk, linkTalkBlocker, links, type LinkGroup } from "./links.js";

// The link gate for the links talk door: the add,
// remove, and delete doors on this registry all read
// it through a fold-corrected ONE source, but
// `sam links talk <id> <from> <to> <message>` rode
// linkExchange with a raw id and raw speaker names,
// so an unknown or folded id died on the bare
// "Link not found" - the value not even echoed, no
// registry, no fold correction - and a speaker who
// is not a member, or a real member typed folded,
// died on the bare "Both profiles must belong to
// the link", which cannot tell an unknown name from
// a folded member. Talk is the consequential door
// of the family: it runs a real model turn as the
// responder and creates the link chat when none
// exists. The door now resolves FIRST through
// linkTalkBlocker / findLinkForTalk: the id through
// linkDeleteBlocker (the registry's ONE source) and
// each speaker, from before to, through
// linkMemberRemoveBlocker (the ONE source over a
// group's membership). linkExchange keeps its bare
// contract for internal callers (the sam_ask_linked
// own tool rides it with ids and names from its own
// turn).

function fresh(): { root: string; first: LinkGroup; second: LinkGroup } {
  const root = mkdtempSync(join(tmpdir(), "sam-link-talk-gate-"));
  const db = new ChatStore(root);
  try { for (const name of ["alex", "blair", "second-shift"]) db.createAgent(name, "Help " + name + ".", {}); } finally { db.close(); }
  const first = createLink(root, "core bridge", ["sam", "alex"]);
  const second = createLink(root, "pair bridge", ["second-shift", "blair"]);
  return { root, first, second };
}

function registry(root: string): string {
  return links(root).map(g => g.id + " (name \"" + g.name + "\", " + g.members.length + " members)").join(", ");
}

function chatCount(root: string): number {
  const db = new ChatStore(root);
  try { return db.list().length; } finally { db.close(); }
}

test("link talk gate: exact members read no blocker and the resolved exchange lands", async () => {
  const { root, first } = fresh();
  try {
    assert.equal(linkTalkBlocker(root, first.id, "sam", "alex"), null);
    const target = findLinkForTalk(root, first.id, "sam", "alex");
    assert.equal(target.group.id, first.id);
    assert.equal(target.from, "sam");
    assert.equal(target.to, "alex");
    const seen: string[] = [];
    const reply = await linkExchange(root, target.group.id, target.from, target.to, "Draft the plan?", {
      runTurn: async (_chatId: string, content: string) => { seen.push(content); return "On it."; },
    });
    assert.equal(reply, "On it.");
    assert.deepEqual(seen, ["[sam] Draft the plan?"]);
    assert.equal(chatCount(root), 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link talk gate: an unknown id refuses through the registry's ONE source and says nothing", () => {
  const { root } = fresh();
  try {
    const blocker = linkTalkBlocker(root, "deadbeef-0000", "sam", "alex");
    assert.equal(blocker, "Link not found: \"deadbeef-0000\". Link groups: " + registry(root));
    assert.throws(() => findLinkForTalk(root, "deadbeef-0000", "sam", "alex"), new Error(blocker as string));
    assert.throws(() => findLink(root, "deadbeef-0000"), new Error(blocker as string));
    assert.equal(chatCount(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link talk gate: a folded id is refused with the correction before any speaker is judged", () => {
  const { root, first } = fresh();
  try {
    const folded = first.id.toUpperCase();
    const blocker = linkTalkBlocker(root, folded, "nobody", "alex");
    assert.equal(blocker, "Link not found: \"" + folded + "\". Link groups: " + registry(root) + ". Did you mean \"" + first.id + "\"?");
    assert.throws(() => findLinkForTalk(root, folded, "sam", "alex"), new Error(blocker as string));
    assert.equal(chatCount(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link talk gate: a non-member speaker refuses naming the group by id, name, and count only, and says nothing", () => {
  const { root, first } = fresh();
  try {
    const blocker = linkTalkBlocker(root, first.id, "sam", "blair");
    assert.equal(blocker, "Profile \"blair\" is not a member of link " + first.id + " (name \"core bridge\", 2 members)");
    assert.ok(!(blocker as string).includes("alex"));
    assert.throws(() => findLinkForTalk(root, first.id, "sam", "blair"), new Error(blocker as string));
    assert.equal(chatCount(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link talk gate: a folded real member is refused with the one fold correction and says nothing", () => {
  const { root, second } = fresh();
  try {
    const blocker = linkTalkBlocker(root, second.id, "Second Shift", "blair");
    assert.equal(blocker, "Profile \"Second Shift\" is not a member of link " + second.id + " (name \"pair bridge\", 2 members). Did you mean \"second-shift\"?");
    assert.throws(() => findLinkForTalk(root, second.id, "Second Shift", "blair"), new Error(blocker as string));
    assert.equal(chatCount(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link talk gate: linkExchange keeps its bare contract for internal callers", async () => {
  const { root, first } = fresh();
  try {
    const runTurn = async () => "unused";
    await assert.rejects(() => linkExchange(root, "nope", "sam", "alex", "Hello?", { runTurn }), /^Error: Link not found$/);
    await assert.rejects(() => linkExchange(root, first.id, "sam", "blair", "Hello?", { runTurn }), /must belong to the link/);
    await assert.rejects(() => linkExchange(root, first.id, "sam", "sam", "Hello?", { runTurn }), /itself/);
    assert.equal(chatCount(root), 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
