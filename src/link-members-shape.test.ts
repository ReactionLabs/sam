import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  addLinkMember, assertLinkMembers, createLink, links, removeLinkMember,
  updateLinkGroup, visibleScopes, type LinkGroup,
} from "./links.js";

// Link members grading (gap found 2026-12-09, hourly
// run 14:04 EST, proven in that run's research): the id
// and name grades landed at 12:04 and 13:04, but a
// stored members still rode the fold ungraded beside
// them while members IS the link's membership -
// visibleScopes filters on g.members.includes(actor)
// to mint the shared scope on every memory read. Beside
// one clean link, members stored as the string
// "alexandra" read back raw through links() unnamed AND
// minted that link's scope for "alex" anyway (a string
// includes is a substring test); members 42, true, {},
// null, or absent read back raw and crashed
// visibleScopes with a raw TypeError; members with a
// duplicate, an upper-case, padded, empty, numeric, or
// null member, a 65-char member, or a member with a
// space all read back raw unnamed. The fold now grades
// every record beside the id and name grades, and the
// grade runs after the store touch closes - a shape
// failure is not a store failure, so no link-failed
// line is ledgered for it. No stored member ever enters
// the error: member lists are scoping data, not shape
// facts. The grade takes any length: removeLinkMember
// only filters, so one or even zero stored members is a
// shape the writers legitimately leave behind.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-link-members-shape-"));
}

function seedProfiles(root: string, names: string[]): void {
  const db = new ChatStore(root);
  try { for (const name of names) db.createAgent(name, "Help " + name + ".", {}); } finally { db.close(); }
}

function record(over: Partial<LinkGroup> = {}): LinkGroup {
  return {
    id: "link-1", name: "alex + blair", members: ["alex", "blair"],
    created_at: "2026-12-09T00:00:00.000Z", ...over,
  };
}

/** Rewrite one stored members the way a pre-grade
 *  record or a hand edit of links.db leaves it (the
 *  data payload only; the row key stays the clean id,
 *  the fold's own seam). */
function poisonMembers(root: string, rowId: string, members: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "links.db"));
  try {
    const row = db.prepare("SELECT data FROM link_groups WHERE id=?").get(rowId) as { data: string };
    const group = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete group.members; else group.members = members;
    db.prepare("UPDATE link_groups SET data=? WHERE id=?").run(JSON.stringify(group), rowId);
  } finally { db.close(); }
}

function storedMembers(root: string, rowId: string): unknown {
  const db = openDatabase(join(root, ".sam", "links.db"));
  try {
    const row = db.prepare("SELECT data FROM link_groups WHERE id=?").get(rowId) as { data: string };
    return (JSON.parse(row.data) as { members?: unknown }).members;
  } finally { db.close(); }
}

test("link-members-shape: the grade dies named on every members outside the writers' shape, and never carries a stored member", () => {
  for (const bad of [
    null, undefined, "alexandra", 42, 0, true, {},
    ["alex", "alex"], ["ALEX", "sam"], [" alex", "sam"], ["alex ", "sam"],
    ["", "sam"], [42, "sam"], [null, "sam"], [true, "sam"], [{}, "sam"],
    ["a".repeat(65), "sam"], ["al ex", "sam"], ["-alex", "sam"], ["9alex", "sam"],
  ]) {
    assert.throws(
      () => assertLinkMembers(record({ members: bad as LinkGroup["members"] })),
      /Link members is not a valid link members/,
    );
  }
  for (const good of [[], ["alex"], ["alex", "blair"], ["sam", "dip"], ["a".repeat(64), "core"], ["a.b-c_d", "sam"]]) {
    assert.doesNotThrow(() => assertLinkMembers(record({ members: good })));
  }
  assert.throws(
    () => assertLinkMembers(record({ members: ["Secret Member Value!", "sam"] as LinkGroup["members"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("Secret Member Value!"),
  );
});

test("link-members-shape: poisoned members fail the registry read named, with no link-failed line", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const clean = createLink(root, "alex + blair", ["alex", "blair"]);
    const poisoned = createLink(root, "alex + sam", ["alex", "sam"]);
    poisonMembers(root, poisoned.id, ["alex", "alex"]);
    assert.throws(() => links(root), /Link members is not a valid link members/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
    assert.deepEqual(storedMembers(root, clean.id), clean.members);
    assert.deepEqual(storedMembers(root, poisoned.id), ["alex", "alex"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-members-shape: string members stop visibleScopes named instead of granting the scope by substring", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonMembers(root, group.id, "alexandra");
    assert.throws(() => visibleScopes(root, "alex"), /Link members is not a valid link members/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-members-shape: poisoned members stop the single-row read doors named and patch nothing", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair", "carol"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonMembers(root, group.id, [42, "sam"]);
    assert.throws(() => updateLinkGroup(root, group.id, { name: "renamed" }), /Link members is not a valid link members/);
    assert.throws(() => addLinkMember(root, group.id, "carol"), /Link members is not a valid link members/);
    assert.throws(() => removeLinkMember(root, group.id, "blair"), /Link members is not a valid link members/);
    assert.deepEqual(storedMembers(root, group.id), [42, "sam"]);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-members-shape: absent members fail the read named instead of crashing the scope filter", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonMembers(root, group.id, undefined, true);
    assert.throws(() => links(root), /Link members is not a valid link members/);
    assert.throws(() => visibleScopes(root, "blair"), /Link members is not a valid link members/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-members-shape: a clean registry reads back exactly, scopes exactly, and round-trips its writes down to zero members", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair", "carol"]);
    const group = createLink(root, "alex + blair", ["alex", "blair", "alex"]);
    assert.deepEqual(group.members, ["alex", "blair"]);
    const listed = links(root);
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0], group);
    assert.deepEqual(visibleScopes(root, "alex"), ["profile:alex", "link:" + group.id]);
    assert.deepEqual(visibleScopes(root, "carol"), ["profile:carol"]);
    const grown = addLinkMember(root, group.id, "carol");
    assert.deepEqual(grown.members, ["alex", "blair", "carol"]);
    const shrunk = removeLinkMember(root, group.id, "blair");
    assert.deepEqual(shrunk.members, ["alex", "carol"]);
    const one = removeLinkMember(root, group.id, "carol");
    assert.deepEqual(one.members, ["alex"]);
    assert.deepEqual(links(root)[0]?.members, ["alex"]);
    const zero = removeLinkMember(root, group.id, "alex");
    assert.deepEqual(zero.members, []);
    assert.deepEqual(links(root)[0]?.members, []);
    assert.deepEqual(visibleScopes(root, "alex"), ["profile:alex"]);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
