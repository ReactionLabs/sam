import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  addLinkMember, assertLinkName, createLink, links, removeLinkMember,
  updateLinkGroup, visibleScopes, type LinkGroup,
} from "./links.js";

// Link name grading (gap found 2026-12-09, hourly run
// 13:04 EST, proven in that run's research): the id
// grade landed at 12:04, but a stored name still rode
// the fold ungraded beside it while name IS the link's
// human label - describeLinkGroup prints it into every
// registry refusal on this store, the CLI links views
// carry it, and the spawn path's link note quotes it.
// Beside one clean link, groups stored with name "",
// " alex + blair", "alex + blair ", "   ", an 81-char
// string, 42, true, {}, [], null, or 123.5 all read
// back raw through links() unnamed, and a group stored
// with name absent read back with the field silently
// missing. The fold now grades every record beside the
// id grade, and the grade runs after the store touch
// closes - a shape failure is not a store failure, so
// no link-failed line is ledgered for it. The stored
// value never enters the error: a name is a human label
// pasted into operator surfaces, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-link-name-shape-"));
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

/** Rewrite one stored name the way a pre-grade record
 *  or a hand edit of links.db leaves it (the data
 *  payload only; the row key stays the clean id, the
 *  fold's own seam). */
function poisonName(root: string, rowId: string, name: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "links.db"));
  try {
    const row = db.prepare("SELECT data FROM link_groups WHERE id=?").get(rowId) as { data: string };
    const group = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete group.name; else group.name = name;
    db.prepare("UPDATE link_groups SET data=? WHERE id=?").run(JSON.stringify(group), rowId);
  } finally { db.close(); }
}

function storedName(root: string, rowId: string): unknown {
  const db = openDatabase(join(root, ".sam", "links.db"));
  try {
    const row = db.prepare("SELECT data FROM link_groups WHERE id=?").get(rowId) as { data: string };
    return (JSON.parse(row.data) as { name?: unknown }).name;
  } finally { db.close(); }
}

test("link-name-shape: the grade dies named on every name outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", " alex + blair", "alex + blair ", "   ", "x".repeat(81), 42, 0, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertLinkName(record({ name: bad as LinkGroup["name"] })),
      /Link name is not a valid link name/,
    );
  }
  for (const good of ["alex + blair", "x", "x".repeat(80), "dip + core"]) {
    assert.doesNotThrow(() => assertLinkName(record({ name: good })));
  }
  assert.throws(
    () => assertLinkName(record({ name: " secret-name-value" as LinkGroup["name"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-name-value"),
  );
});

test("link-name-shape: a poisoned name fails the registry read named, with no link-failed line", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const clean = createLink(root, "alex + blair", ["alex", "blair"]);
    const poisoned = createLink(root, "alex + sam", ["alex", "sam"]);
    poisonName(root, poisoned.id, 42);
    assert.throws(() => links(root), /Link name is not a valid link name/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
    assert.equal(storedName(root, clean.id), clean.name);
    assert.equal(storedName(root, poisoned.id), 42);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-name-shape: a poisoned name stops visibleScopes named instead of serving the label", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonName(root, group.id, "");
    assert.throws(() => visibleScopes(root, "alex"), /Link name is not a valid link name/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-name-shape: a poisoned name stops the single-row read doors named and patches nothing", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair", "carol"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonName(root, group.id, " padded name");
    assert.throws(() => updateLinkGroup(root, group.id, { name: "renamed" }), /Link name is not a valid link name/);
    assert.throws(() => addLinkMember(root, group.id, "carol"), /Link name is not a valid link name/);
    assert.throws(() => removeLinkMember(root, group.id, "blair"), /Link name is not a valid link name/);
    assert.equal(storedName(root, group.id), " padded name");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-name-shape: an absent name fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonName(root, group.id, undefined, true);
    assert.throws(() => links(root), /Link name is not a valid link name/);
    assert.throws(() => visibleScopes(root, "blair"), /Link name is not a valid link name/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-name-shape: a clean registry reads back exactly, scopes exactly, and round-trips its writes", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair", "carol"]);
    const group = createLink(root, "  alex + blair  ", ["alex", "blair"]);
    assert.equal(group.name, "alex + blair");
    const listed = links(root);
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0], group);
    assert.deepEqual(visibleScopes(root, "alex"), ["profile:alex", "link:" + group.id]);
    assert.deepEqual(visibleScopes(root, "carol"), ["profile:carol"]);
    const grown = addLinkMember(root, group.id, "carol");
    assert.deepEqual(grown.members, ["alex", "blair", "carol"]);
    const shrunk = removeLinkMember(root, group.id, "blair");
    assert.deepEqual(shrunk.members, ["alex", "carol"]);
    const renamed = updateLinkGroup(root, group.id, { name: "alex + carol" });
    assert.equal(renamed?.name, "alex + carol");
    assert.equal(links(root)[0]?.name, "alex + carol");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
