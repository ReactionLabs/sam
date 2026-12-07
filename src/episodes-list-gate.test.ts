import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { episodeListBlocker, findEpisodesForList, listEpisodes, writeEpisode } from "./episodes.js";

// The read gate for the episodes list door: the sibling
// filter doors on this census (usage summary --actor,
// usage context --actor, preferences list, loops list)
// resolve a GIVEN name through their registry's ONE source
// before reading, but `sam episodes list --profile <name>`
// rode listEpisodes with a raw name, so an unknown
// well-formed profile read as a silent empty list with
// exit 0 - byte-identical to a registered profile that
// genuinely holds no episodes - and a folded profile died
// on listEpisodes' bare "Invalid profile", naming no
// registry and offering no correction, at the door the
// owner uses to read a profile's episodic history. The
// door now resolves a GIVEN --profile FIRST through
// episodeListBlocker / findEpisodesForList; no --profile
// still lists every profile. listEpisodes keeps its
// existing contract for internal callers (they name their
// profile by construction, or not at all).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-episodes-list-gate-")); }

const today = new Date().toISOString().slice(0, 10);

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function plant(root: string, profile: string, content: string): void {
  writeEpisode(root, profile, today, [{ chatId: "c-" + profile, title: "Desk", messages: [{ role: "user", content, created_at: today + "T02:00:00.000Z" }] }]);
}

test("episodes list gate: sam and a registered profile read no blocker, and no profile lists every profile's episodes", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "core day");
    plant(root, "second-shift", "shift day");
    assert.equal(episodeListBlocker(root, "sam"), null);
    assert.equal(episodeListBlocker(root, "second-shift"), null);
    assert.equal(findEpisodesForList(root, "sam").length, 1);
    assert.equal(findEpisodesForList(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("episodes list gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = episodeListBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in episodes list filter. Valid profiles: sam, second-shift");
    assert.throws(() => findEpisodesForList(root, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("episodes list gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "dip");
    register(root, "second-shift");
    const foldedWords = episodeListBlocker(root, "Second Shift");
    assert.equal(foldedWords, "Unknown profile \"Second Shift\" in episodes list filter. Valid profiles: sam, dip, second-shift. Did you mean \"second-shift\"?");
    const foldedCase = episodeListBlocker(root, "DIP");
    assert.equal(foldedCase, "Unknown profile \"DIP\" in episodes list filter. Valid profiles: sam, dip, second-shift. Did you mean \"dip\"?");
    assert.throws(() => findEpisodesForList(root, "DIP"), new Error(foldedCase as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("episodes list gate: a profile's episodes read back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "core day");
    plant(root, "second-shift", "shift day");
    const scoped = findEpisodesForList(root, "second-shift");
    assert.equal(scoped.length, 1);
    assert.match(scoped[0].content, /shift day/);
    assert.equal(findEpisodesForList(root, "sam").length, 1);
    // A registered profile with no episodes reads a true empty list.
    register(root, "trading");
    assert.deepEqual(findEpisodesForList(root, "trading"), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("episodes list gate: a refused list creates no store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findEpisodesForList(root, "Second Shift"));
    assert.equal(existsSync(join(root, ".sam", "missions.db")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("episodes list gate: listEpisodes keeps its existing contract for internal callers", () => {
  const root = fresh();
  try {
    plant(root, "trading", "desk day");
    assert.equal(listEpisodes(root, "trading").length, 1);
    assert.deepEqual(listEpisodes(root, "nosuchprofile"), []);
    assert.throws(() => listEpisodes(root, "Second Shift"), new Error("Invalid profile"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
