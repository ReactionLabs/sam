import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { createLink, deleteLink, findLink, linkDeleteBlocker, links, type LinkGroup } from "./links.js";

// The link gate for the links delete door: link groups
// are listed by id, but `sam links delete <id>` rode
// deleteLink alone, so an unknown id - or a real id
// typed folded (upper-case, or without its hyphens) -
// silently returned {deleted:false}, naming nothing,
// at the door that removes the ONLY bridge between
// profiles: a delete the owner believes landed leaves
// the link in force, and one that never existed reads
// exactly the same. A delete removes the row, so an
// already-deleted id leaves no record and cannot be
// distinguished from never-existed - the refusal names
// the current registry either way. The id IS the key,
// so the registry the blocker names is the link groups
// themselves, each described ONLY by id, name, and
// member count - a group's member list is scoping data
// and never enters a refusal. The CLI delete door now
// resolves through findLink (throwing
// linkDeleteBlocker, the ONE source over the link
// registry alone for this door, before anything is
// deleted) and deletes by the resolved id; deleteLink
// keeps its boolean contract (false on a miss) for
// internal callers - the store seam stays permissive
// by design.

function fresh(): { root: string; first: LinkGroup; second: LinkGroup } {
  const root = mkdtempSync(join(tmpdir(), "sam-link-delete-gate-"));
  const db = new ChatStore(root);
  try { for (const name of ["alex", "blair"]) db.createAgent(name, "Help " + name + ".", {}); } finally { db.close(); }
  const first = createLink(root, "core bridge", ["sam", "alex"]);
  const second = createLink(root, "pair bridge", ["alex", "blair"]);
  return { root, first, second };
}

function registry(root: string): string {
  return links(root).map(g => g.id + " (name \"" + g.name + "\", " + g.members.length + " members)").join(", ");
}

test("link delete gate: an exact live id reads no blocker and deletes by the resolved id", () => {
  const { root, first, second } = fresh();
  try {
    assert.equal(linkDeleteBlocker(root, first.id), null);
    const resolved = findLink(root, first.id);
    assert.equal(resolved.id, first.id);
    assert.equal(deleteLink(root, resolved.id), true);
    assert.deepEqual(links(root).map(g => g.id), [second.id]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link delete gate: a folded id is refused with the correction, deletes nothing, and names no member list", () => {
  const { root, first } = fresh();
  try {
    const folded = first.id.toUpperCase();
    const blocker = linkDeleteBlocker(root, folded)!;
    assert.equal(
      blocker,
      "Link not found: \"" + folded + "\". Link groups: " + registry(root)
        + ". Did you mean \"" + first.id + "\"?",
    );
    assert.doesNotMatch(blocker, /alex|blair/);
    assert.throws(() => findLink(root, folded), (e: unknown) => e instanceof Error && e.message === blocker);
    assert.equal(links(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link delete gate: a hyphen-less folded id corrects the same way", () => {
  const { root, second } = fresh();
  try {
    const folded = second.id.replace(/-/g, "");
    const blocker = linkDeleteBlocker(root, folded)!;
    assert.match(blocker, new RegExp("\\. Did you mean \"" + second.id + "\"\\?$"));
    assert.equal(links(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link delete gate: an unknown id names the registry with no correction and no member list", () => {
  const { root } = fresh();
  try {
    const ghost = "123e4567-e89b-12d3-a456-426614174000";
    const blocker = linkDeleteBlocker(root, ghost)!;
    assert.equal(blocker, "Link not found: \"" + ghost + "\". Link groups: " + registry(root));
    assert.doesNotMatch(blocker, /alex|blair/);
    assert.throws(() => findLink(root, ghost));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link delete gate: an empty registry names none recorded", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-link-delete-gate-"));
  try {
    assert.equal(
      linkDeleteBlocker(root, "123e4567-e89b-12d3-a456-426614174000"),
      "Link not found: \"123e4567-e89b-12d3-a456-426614174000\". Link groups: none recorded",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link delete gate: a repeat delete after a landed delete refuses loudly, naming the current registry", () => {
  const { root, first, second } = fresh();
  try {
    assert.equal(deleteLink(root, first.id), true);
    const blocker = linkDeleteBlocker(root, first.id)!;
    assert.equal(blocker, "Link not found: \"" + first.id + "\". Link groups: " + registry(root));
    assert.match(blocker, new RegExp(second.id));
    assert.throws(() => findLink(root, first.id), (e: unknown) => e instanceof Error && e.message === blocker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link delete gate: the store seam keeps its boolean contract", () => {
  const { root, first } = fresh();
  try {
    assert.equal(deleteLink(root, "nope"), false);
    assert.equal(deleteLink(root, first.id), true);
    assert.equal(deleteLink(root, first.id), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
