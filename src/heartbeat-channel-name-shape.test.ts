import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addChannel } from "./channels.js";
import {
  heartbeatChannelBlocker, heartbeatChannelId, normalizeHeartbeatChannelName,
} from "./heartbeat.js";
import { openDatabase } from "./sqlite.js";

// Heartbeat-channel name shape grading (gap found 2026-12-04,
// hourly run 20:04 EST, proven in this run's research):
// heartbeatChannelBlocker folds stored channel names through
// normalizeHeartbeatChannelName, and that fold threw raw
// "(value ?? \"\").toLowerCase is not a function" on a
// stored name carried as a number, so ANY refusal - an
// unknown name, a folded good name, a numeric-looking
// name - died raw and no heartbeat job could be created
// or proposed naming a channel by folded name while the
// corrupt row sat anywhere in the store (exact-name and
// exact-id paths never touched the fold and kept working).
// The gate now grades the name it folds:
// normalizeHeartbeatChannelName dies named on a non-string
// caller value, the fold filter skips non-string stored
// names (one can never fold-match a string target), and the
// registry listing renders a misshapen stored name through
// heartbeatChannelFailureName - "(channel name is not a
// string)" - so the door keeps working for every
// well-formed channel and the bad row stays nameable by
// exact id.

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-channel-name-shape-"));
}

/** Rewrite one stored channel's JSON through raw SQL, the shape a
 *  hand edit / migration / corrupt row leaves. */
function rewriteChannel(root: string, id: string, mutate: (channel: Record<string, unknown>) => void): void {
  const db = openDatabase(join(root, ".sam", "channels.db"));
  try {
    const row = db.prepare("SELECT data FROM channels WHERE id = ?").get(id) as { data: string };
    const stored = JSON.parse(row.data) as Record<string, unknown>;
    mutate(stored);
    db.prepare("UPDATE channels SET data = ? WHERE id = ?").run(JSON.stringify(stored), id);
  } finally { db.close(); }
}

function freshCorrupt(): { root: string; goodId: string; badId: string } {
  const root = scratch();
  const good = addChannel(root, "telegram", "Dip Telegram", "dip", "SAM_CHANNEL_TG_MAIN", []);
  const bad = addChannel(root, "telegram", "Second Channel", "dip", "SAM_CHANNEL_TG_TWO", []);
  rewriteChannel(root, bad.id, (stored) => { stored.name = 42; });
  return { root, goodId: good.id, badId: bad.id };
}

test("heartbeat-channel-name-shape: an unknown name refuses naming the registry with the misshapen row listed shape-only", () => {
  const { root, goodId, badId } = freshCorrupt();
  try {
    const blocker = heartbeatChannelBlocker(root, "chan-gone")!;
    assert.equal(
      blocker,
      "Unknown channel \"chan-gone\" in heartbeat detail. Valid channels: Dip Telegram (" + goodId + "), (channel name is not a string) (" + badId + ")",
    );
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.throws(() => { const b = heartbeatChannelBlocker(root, "chan-gone"); if (b) throw Error(b); }, (e: unknown) => e instanceof Error && e.message === blocker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-channel-name-shape: a folded good name still corrects with a misshapen row in the store", () => {
  const { root, goodId, badId } = freshCorrupt();
  try {
    const blocker = heartbeatChannelBlocker(root, "dip telegram")!;
    assert.equal(
      blocker,
      "Unknown channel \"dip telegram\" in heartbeat detail. Valid channels: Dip Telegram (" + goodId + "), (channel name is not a string) (" + badId + "). Did you mean \"Dip Telegram\" (" + goodId + ")?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-channel-name-shape: a numeric-looking name never fold-matches the misshapen row", () => {
  const { root } = freshCorrupt();
  try {
    const blocker = heartbeatChannelBlocker(root, "42")!;
    assert.match(blocker, /^Unknown channel "42" in heartbeat detail\. Valid channels: /);
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.match(blocker, /\(channel name is not a string\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-channel-name-shape: an exact good name and id read no blocker and an exact corrupt id still names the channel", () => {
  const { root, goodId, badId } = freshCorrupt();
  try {
    assert.equal(heartbeatChannelBlocker(root, "Dip Telegram"), null);
    assert.equal(heartbeatChannelBlocker(root, goodId), null);
    assert.equal(heartbeatChannelBlocker(root, badId), null);
    assert.equal(heartbeatChannelId(root, "Dip Telegram"), goodId);
    assert.equal(heartbeatChannelId(root, badId), badId);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-channel-name-shape: normalizeHeartbeatChannelName dies named on a non-string value", () => {
  for (const bad of [42, null, undefined, {}, ["x"]]) {
    assert.throws(
      () => normalizeHeartbeatChannelName(bad as unknown as string),
      /Heartbeat channel name is not a string/,
    );
  }
  assert.equal(normalizeHeartbeatChannelName("Dip_Telegram"), "diptelegram");
  assert.equal(normalizeHeartbeatChannelName(""), "");
});

test("heartbeat-channel-name-shape: an object-named stored row lists shape-only and folds nothing", () => {
  const root = scratch();
  try {
    const good = addChannel(root, "telegram", "Dip Telegram", "dip", "SAM_CHANNEL_TG_MAIN", []);
    const bad = addChannel(root, "telegram", "Second Channel", "dip", "SAM_CHANNEL_TG_TWO", []);
    rewriteChannel(root, bad.id, (stored) => { stored.name = { folded: "second-channel" }; });
    // "Second_Channel" folds to "secondchannel", which matches
    // nothing (the object row is skipped, never folded) - so no
    // correction, and the good channel still corrects on its own
    // folded name.
    const blocker = heartbeatChannelBlocker(root, "Second_Channel")!;
    assert.match(blocker, /\(channel name is not a string\)/);
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.match(heartbeatChannelBlocker(root, "DIP_TELEGRAM")!, /Did you mean "Dip Telegram"/);
    assert.equal(heartbeatChannelBlocker(root, "Dip Telegram"), null);
    assert.equal(heartbeatChannelId(root, bad.id), bad.id);
    assert.equal(good.id.length > 0, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-channel-name-shape: a null stored name lists shape-only and an empty registry still reads none registered", () => {
  const root = scratch();
  try {
    assert.equal(
      heartbeatChannelBlocker(root, "chan-gone"),
      "Unknown channel \"chan-gone\" in heartbeat detail. Valid channels: none registered",
    );
    const bad = addChannel(root, "telegram", "Second Channel", "dip", "SAM_CHANNEL_TG_TWO", []);
    rewriteChannel(root, bad.id, (stored) => { stored.name = null; });
    assert.equal(
      heartbeatChannelBlocker(root, "chan-gone"),
      "Unknown channel \"chan-gone\" in heartbeat detail. Valid channels: (channel name is not a string) (" + bad.id + ")",
    );
    assert.equal(heartbeatChannelBlocker(root, bad.id), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
