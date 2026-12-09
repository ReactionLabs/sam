import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  addLinkMember, assertLinkCreatedAt, createLink, links, removeLinkMember,
  updateLinkGroup, visibleScopes, type LinkGroup,
} from "./links.js";

// Link created_at grading (gap found 2026-12-09,
// hourly run 15:04 EST, proven in that run's research):
// the id, name, and members grades landed at 12:04,
// 13:04, and 14:04, but a stored created_at still rode
// the fold ungraded beside them while created_at IS
// the link's birth stamp - the CLI links views carry
// the whole record, so the stamp is served raw as the
// group's true creation time. Beside one clean link,
// created_at 42, "", "not-a-date", null, true, {}, [],
// and 123.5 all read back raw through links() unnamed,
// an absent created_at read back with the field
// silently missing, and updateLinkGroup rewrote the
// record with the misshapen stamp preserved. The fold
// now grades every record beside the id, name, and
// members grades, and the grade runs after the store
// touch closes - a shape failure is not a store
// failure, so no link-failed line is ledgered for it.
// The grade is shape plus parseability (the mini
// created_at precedent): a parseable string passes
// even when it is not the writers' ISO form, and no
// stored stamp ever enters the error.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-link-createdat-shape-"));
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

/** Rewrite one stored created_at the way a pre-grade
 *  record or a hand edit of links.db leaves it (the
 *  data payload only; the row key stays the clean id,
 *  the fold's own seam). */
function poisonCreatedAt(root: string, rowId: string, createdAt: unknown, remove = false): void {
  const db = openDatabase(join(root, ".sam", "links.db"));
  try {
    const row = db.prepare("SELECT data FROM link_groups WHERE id=?").get(rowId) as { data: string };
    const group = JSON.parse(row.data) as Record<string, unknown>;
    if (remove) delete group.created_at; else group.created_at = createdAt;
    db.prepare("UPDATE link_groups SET data=? WHERE id=?").run(JSON.stringify(group), rowId);
  } finally { db.close(); }
}

function storedCreatedAt(root: string, rowId: string): unknown {
  const db = openDatabase(join(root, ".sam", "links.db"));
  try {
    const row = db.prepare("SELECT data FROM link_groups WHERE id=?").get(rowId) as { data: string };
    return (JSON.parse(row.data) as { created_at?: unknown }).created_at;
  } finally { db.close(); }
}

test("link-createdat-shape: the grade dies named on every created_at outside the writers' shape, and never carries the stored stamp", () => {
  for (const bad of [null, undefined, 42, 0, 123.5, true, {}, [], "", "not-a-date", "2026-13-40T99:99:99Z"]) {
    assert.throws(
      () => assertLinkCreatedAt(record({ created_at: bad as LinkGroup["created_at"] })),
      /Link created_at is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-09T00:00:00.000Z", "2026-11-09T03:26:53.252Z", "2026-12-09", "Dec 9, 2026"]) {
    assert.doesNotThrow(() => assertLinkCreatedAt(record({ created_at: good })));
  }
  assert.throws(
    () => assertLinkCreatedAt(record({ created_at: "Secret Stamp Value!" as LinkGroup["created_at"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("Secret Stamp Value!"),
  );
});

test("link-createdat-shape: a poisoned created_at fails the registry read named, with no link-failed line", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const clean = createLink(root, "alex + blair", ["alex", "blair"]);
    const poisoned = createLink(root, "alex + sam", ["alex", "sam"]);
    poisonCreatedAt(root, poisoned.id, 42);
    assert.throws(() => links(root), /Link created_at is not a valid timestamp/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
    assert.equal(storedCreatedAt(root, clean.id), clean.created_at);
    assert.equal(storedCreatedAt(root, poisoned.id), 42);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-createdat-shape: a poisoned created_at stops the single-row read doors named and patches nothing", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair", "carol"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonCreatedAt(root, group.id, "not-a-date");
    assert.throws(() => updateLinkGroup(root, group.id, { name: "renamed" }), /Link created_at is not a valid timestamp/);
    assert.throws(() => addLinkMember(root, group.id, "carol"), /Link created_at is not a valid timestamp/);
    assert.throws(() => removeLinkMember(root, group.id, "blair"), /Link created_at is not a valid timestamp/);
    assert.equal(storedCreatedAt(root, group.id), "not-a-date");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-createdat-shape: an absent created_at fails the read named instead of serving a record with no birth stamp", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonCreatedAt(root, group.id, undefined, true);
    assert.throws(() => links(root), /Link created_at is not a valid timestamp/);
    assert.throws(() => visibleScopes(root, "blair"), /Link created_at is not a valid timestamp/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-createdat-shape: a parseable non-ISO stamp reads back, shape plus parseability only", () => {
  const root = scratch();
  try {
    seedProfiles(root, ["alex", "blair"]);
    const group = createLink(root, "alex + blair", ["alex", "blair"]);
    poisonCreatedAt(root, group.id, "2026-12-09");
    const listed = links(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.created_at, "2026-12-09");
    assert.deepEqual(visibleScopes(root, "alex"), ["profile:alex", "link:" + group.id]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("link-createdat-shape: a clean registry reads back exactly, scopes exactly, and round-trips its writes", () => {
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
    assert.equal(grown.created_at, group.created_at);
    const renamed = updateLinkGroup(root, group.id, { name: "alex + blair + carol" });
    assert.equal(renamed?.name, "alex + blair + carol");
    assert.equal(renamed?.created_at, group.created_at);
    const shrunk = removeLinkMember(root, group.id, "blair");
    assert.deepEqual(shrunk.members, ["alex", "carol"]);
    assert.equal(shrunk.created_at, group.created_at);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "link-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
