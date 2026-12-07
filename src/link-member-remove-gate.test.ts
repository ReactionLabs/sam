import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { addLinkMember, createLink, findLink, findLinkMemberToRemove, linkMemberRemoveBlocker, links, removeLinkMember, type LinkGroup } from "./links.js";

// The link gate for the links member doors: the delete
// door on this registry reads the registry through
// findLink (linkDeleteBlocker, the ONE source), but
// `sam links add <id> <member>` and `sam links remove
// <id> <member>` rode addLinkMember / removeLinkMember
// directly with a raw id, so an unknown or folded id died
// on the bare "Link not found" - no registry, no fold
// correction - at the doors that change WHO shares the
// one memory level. The remove door never validated the
// member at all: removing a profile that is not in the
// group (an unknown name, or a real member typed folded)
// silently returned the group unchanged, so a removal the
// owner believes landed leaves that profile still linked.
// Both CLI doors now resolve the id through findLink
// before anything changes, and the remove door resolves
// the member through linkMemberRemoveBlocker /
// findLinkMemberToRemove (the ONE source over this
// group's membership for this door): an exact member
// reads no blocker; anything else refuses with the value
// echoed and the group described ONLY by id, name, and
// member count (a group's member list is scoping data
// and never enters a refusal beyond the one fold
// correction). addLinkMember / removeLinkMember keep
// their contracts for internal callers - the store seam
// stays permissive by design.

function fresh(): { root: string; first: LinkGroup; second: LinkGroup } {
  const root = mkdtempSync(join(tmpdir(), "sam-link-member-remove-gate-"));
  const db = new ChatStore(root);
  try { for (const name of ["alex", "blair", "second-shift"]) db.createAgent(name, "Help " + name + ".", {}); } finally { db.close(); }
  const first = createLink(root, "core bridge", ["sam", "alex"]);
  const second = createLink(root, "pair bridge", ["second-shift", "blair"]);
  return { root, first, second };
}

function registry(root: string): string {
  return links(root).map(g => g.id + " (name \"" + g.name + "\", " + g.members.length + " members)").join(", ");
}

test("link member gate: an exact member reads no blocker and removes by the resolved id and member", () => {
  const { root, first } = fresh();
  try {
    assert.equal(linkMemberRemoveBlocker(root, first.id, "alex"), null);
    const target = findLinkMemberToRemove(root, first.id, "alex");
    assert.equal(target.group.id, first.id);
    assert.equal(target.member, "alex");
    const shrunk = removeLinkMember(root, target.group.id, target.member);
    assert.deepEqual(shrunk.members, ["sam"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link member gate: an unknown id refuses through the registry's ONE source, naming no member list", () => {
  const { root, first } = fresh();
  try {
    const blocker = linkMemberRemoveBlocker(root, "deadbeef-0000", "alex");
    assert.equal(blocker, "Link not found: \"deadbeef-0000\". Link groups: " + registry(root));
    assert.throws(() => findLinkMemberToRemove(root, "deadbeef-0000", "alex"), new Error(blocker as string));
    assert.throws(() => findLink(root, "deadbeef-0000"), new Error(blocker as string));
    assert.deepEqual(links(root).find(g => g.id === first.id)?.members, ["sam", "alex"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link member gate: a folded id is refused with the correction before any member is judged", () => {
  const { root, first } = fresh();
  try {
    const folded = first.id.toUpperCase();
    const blocker = linkMemberRemoveBlocker(root, folded, "alex");
    assert.equal(blocker, "Link not found: \"" + folded + "\". Link groups: " + registry(root) + ". Did you mean \"" + first.id + "\"?");
    assert.throws(() => findLinkMemberToRemove(root, folded, "alex"), new Error(blocker as string));
    assert.deepEqual(links(root).find(g => g.id === first.id)?.members, ["sam", "alex"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link member gate: a non-member refuses naming the group by id, name, and count only, and removes nothing", () => {
  const { root, first } = fresh();
  try {
    const blocker = linkMemberRemoveBlocker(root, first.id, "blair");
    assert.equal(blocker, "Profile \"blair\" is not a member of link " + first.id + " (name \"core bridge\", 2 members)");
    assert.ok(!(blocker as string).includes("sam"));
    assert.throws(() => findLinkMemberToRemove(root, first.id, "blair"), new Error(blocker as string));
    assert.deepEqual(links(root).find(g => g.id === first.id)?.members, ["sam", "alex"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link member gate: a folded real member is refused with the one fold correction and removes nothing", () => {
  const { root, second } = fresh();
  try {
    const blocker = linkMemberRemoveBlocker(root, second.id, "Second Shift");
    assert.equal(blocker, "Profile \"Second Shift\" is not a member of link " + second.id + " (name \"pair bridge\", 2 members). Did you mean \"second-shift\"?");
    assert.throws(() => findLinkMemberToRemove(root, second.id, "Second Shift"), new Error(blocker as string));
    assert.deepEqual(links(root).find(g => g.id === second.id)?.members, ["second-shift", "blair"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link member gate: the add door resolves the id through findLink before the member is judged", () => {
  const { root, first } = fresh();
  try {
    assert.throws(() => addLinkMember(root, findLink(root, "deadbeef-0000").id, "blair"), /Link not found: "deadbeef-0000"\. Link groups: /);
    const grown = addLinkMember(root, findLink(root, first.id).id, "blair");
    assert.deepEqual(grown.members, ["sam", "alex", "blair"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link member gate: removeLinkMember keeps its bare contract for internal callers", () => {
  const { root, first } = fresh();
  try {
    assert.throws(() => removeLinkMember(root, "nope", "alex"), /Link not found/);
    const unchanged = removeLinkMember(root, first.id, "blair");
    assert.deepEqual(unchanged.members, ["sam", "alex"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
