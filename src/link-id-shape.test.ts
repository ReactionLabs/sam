import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  addLinkMember, assertLinkId, createLink, links, removeLinkMember,
  updateLinkGroup, visibleScopes, type LinkGroup,
} from "./links.js";

// Link id grading (gap found 2026-12-09, hourly run
// 12:04 EST, proven in that run's research): rowToLink
// cast each stored row's JSON straight to LinkGroup
// with no grades at all, so a stored id rode the fold
// ungraded while id IS the link's scope key -
// visibleScopes mints "link:" + g.id on every memory
// read. Beside one clean link, groups stored with id
// "", " link-x", "link-x ", "   ", 42, true, {}, [],
// null, or 123.5 all read back raw through links()
// unnamed (scopes "link:", "link:42", and
// "link:[object Object]" minted), and a group stored
// with id absent read back with the field silently
// missing. The fold now grades every record, and the
// grade runs after the store touch closes - a shape
// failure is not a store failure, so no link-failed
// line is ledgered for it. The stored value never
// enters the error: an id can be pasted into operator
// surfaces, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-link-id-shape-"));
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

/** Rewrite one stored id the way a pre-grade record
 *  or a hand edit of links.db leaves it (the data
 *  payload only; the row key stays the clean id, the
 *  fold's own seam). */
function poisonId(root: string, rowId: string, id: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "links.db"));
  try {
    const row = db.prepare("SELECT data FROM link_groups WHERE id=?").get(rowId) as { data: string };
    const group = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete group.id; else group.id = id;
    db.prepare("UPDATE link_groups SET data=? WHERE id=?").run(JSON.stringify(group), rowId);
  } finally { db.close(); }
}

function storedId(root: string, rowId: string): unknown {
  const db = openDatabase(join(root, ".sam", "links.db"));
  try {
    const row = db.prepare("SELECT data FROM link_groups WHERE id=?").get(rowId) as { data: string };
    return (JSON.parse(row.data) as { id?: unknown }).id;
  } finally { db.close(); }
}

test("link-id-shape: the grade dies named on every id outside the writers' shape, and never carries the stored value", () => {
  for (const bad of ["", " link-1", "link-1 ", "   ", 42, 0, null, undefined, true, {}, [], 123.5]) {
    assert.throws(
      () => assertLinkId(record({ id: bad as LinkGroup["id"] })),
      /Link id is not a valid link id/,
    );
  }
  for (const good of ["link-1", "1f9e54c8-4fbf-47a7-850d-6241b06ec07a", "x"]) {
    assert.doesNotThrow(() => assertLinkId(record({ id: good })));
  }
  assert.throws(
    () => assertLinkId(record({ id: " secret-id-value" as LinkGroup["id"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("secret-id-value"),
  );
});

test("link-id-shape: a poisoned id fails the registry read named, with no link-failed line", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const clean = createLink(root, "alex + blair", ["alex", "blair"]);
    const poisoned = createLink(root, "alex + sam", ["alex", "sam"]);
    poisonId(root, poisoned.id, 42);
    assert.throws(() => links(root), /Link id is not a valid link id/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
    assert.equal(storedId(root, clean.id), clean.id);
    assert.equal(storedId(root, poisoned.id), 42);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-id-shape: a poisoned id stops visibleScopes named instead of minting a phantom scope", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonId(root, group.id, "");
    // Before the grade this minted the phantom scope
    // "link:" for alex; now the resolve seam dies named
    // and ledgers no link-failed line of its own.
    assert.throws(() => visibleScopes(root, "alex"), /Link id is not a valid link id/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-id-shape: a poisoned id stops the single-row read doors named and patches nothing", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair", "carol"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonId(root, group.id, " link-x");
    assert.throws(() => updateLinkGroup(root, group.id, { name: "renamed" }), /Link id is not a valid link id/);
    assert.throws(() => addLinkMember(root, group.id, "carol"), /Link id is not a valid link id/);
    assert.throws(() => removeLinkMember(root, group.id, "blair"), /Link id is not a valid link id/);
    assert.equal(storedId(root, group.id), " link-x");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-id-shape: an absent id fails the read named instead of silently vanishing", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonId(root, group.id, undefined, true);
    assert.throws(() => links(root), /Link id is not a valid link id/);
    assert.throws(() => visibleScopes(root, "blair"), /Link id is not a valid link id/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-id-shape: a clean registry reads back exactly, scopes exactly, and round-trips its writes", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair", "carol"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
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
