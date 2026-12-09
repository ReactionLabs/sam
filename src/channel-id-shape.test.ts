import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel, assertChannelId, channels, getChannel, runnerChannel, setChannelOwners, updateChannel, type Channel } from "./channels.js";
import { openDatabase } from "./sqlite.js";

// Channel id grading (gap found 2026-12-08, hourly
// run 21:04 EST, proven in that run's research):
// rowToChannel cast each stored row's JSON straight to
// Channel, so id rode the fold ungraded beside the
// profile, enabled, owners, tokenEnv, and name grades
// while id IS the channel's key (the store's primary
// key; getChannel, updateChannel, setChannelOwners,
// and removeChannel address a channel by it; pairing,
// bindings validation, and heartbeat delivery resolve
// through it). Beside one clean control, a channel
// stored with id 42, "", "   ", " padded", "padded ",
// null, true, {}, [], or absent read back raw through
// channels() AND getChannel unnamed. The writers' only
// stored shape is a real key (addChannel stamps a
// randomUUID, updateChannel forces the current id, the
// legacy migration imports only a non-empty string id).
// The readers now grade every record they return (a
// string that is its own trim and at least one
// character passes; shape only, never a value), after
// both doors' store-touch try closes, so a shape
// failure ledgers no channel-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-channel-id-shape-"));
}

function channelRow(over: Record<string, unknown> = {}): Channel {
  return {
    id: "c1", kind: "telegram", name: "Shape TG", profile: "trading",
    tokenEnv: "SAM_CHANNEL_SHAPE", ownerIds: [111], enabled: true, ...over,
  } as Channel;
}

/** Rewrite the stored data id of the scratch root's one
 *  channel through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. The row's id column
 *  (the lookup key) stays the real key, exactly as a
 *  hand edit of the data column leaves it. */
function rewriteId(root: string, id: unknown): void {
  const db = openDatabase(join(root, ".sam", "channels.db"));
  try {
    const row = db.prepare("SELECT id, data FROM channels").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (id === undefined) delete rec.id; else rec.id = id;
    db.prepare("UPDATE channels SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("channel-id-shape: the grade dies named on every misshapen id", () => {
  for (const bad of [42, "", "   ", " padded", "padded ", null, undefined, true, {}, []]) {
    assert.throws(
      () => assertChannelId(channelRow({ id: bad })),
      /Channel id is not a valid channel id/,
    );
  }
  for (const good of ["c1", "f59e483a-6690-499c-a013-c0427cf2e5fb", "a"]) {
    assert.doesNotThrow(() => assertChannelId(channelRow({ id: good })));
  }
});

test("channel-id-shape: the grade's error never carries the stored id value", () => {
  assert.throws(
    () => assertChannelId(channelRow({ id: " padded-secret-id " })),
    (error: unknown) => error instanceof Error && !error.message.includes("padded-secret-id"),
  );
  assert.throws(
    () => assertChannelId(channelRow({ id: 424242 })),
    (error: unknown) => error instanceof Error && !error.message.includes("424242"),
  );
});

test("channel-id-shape: misshapen rows die named at both read doors and ledger no channel-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    for (const bad of [42, "", "   ", " padded", null, undefined, {}]) {
      rewriteId(root, bad);
      assert.throws(() => channels(root), /Channel id is not a valid channel id/);
      assert.throws(() => getChannel(root, channel.id), /Channel id is not a valid channel id/);
      assert.throws(() => runnerChannel(root, "telegram"), /Channel id is not a valid channel id/);
      assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-id-shape: writes that ride the lookup read die named instead of patching a misshapen record blind", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    rewriteId(root, 42);
    assert.throws(() => setChannelOwners(root, channel.id, [222]), /Channel id is not a valid channel id/);
    assert.throws(() => updateChannel(root, channel.id, { profile: "dip" }), /Channel id is not a valid channel id/);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-id-shape: a well-shaped stored id for a different row keeps its standing read (shape, not registry membership)", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    rewriteId(root, "some-other-key");
    assert.equal(channels(root)[0]?.id, "some-other-key");
    assert.equal(getChannel(root, channel.id)?.id, "some-other-key");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-id-shape: clean channels read back exactly and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(channels(root), []);
    assert.equal(getChannel(root, "nosuch"), null);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    assert.equal(getChannel(root, channel.id)?.id, channel.id);
    assert.equal(channels(root)[0]?.id, channel.id);
    assert.equal(runnerChannel(root, "telegram", "Shape TG").id, channel.id);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
