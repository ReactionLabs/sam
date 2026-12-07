import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel, assertChannelName, channelNameBlocker, channels, getChannel, runnerChannel, setChannelOwners, updateChannel, type Channel } from "./channels.js";
import { heartbeatChannelBlocker, heartbeatChannelId } from "./heartbeat.js";
import { openDatabase } from "./sqlite.js";

// Channel name grading (gap found 2026-12-06, hourly
// run 22:04 EST, proven in that run's research):
// rowToChannel cast each stored row's JSON straight to
// Channel, so name rode the fold ungraded while name IS
// the channel's human identity and its name-addressing
// key (channelNameBlocker matches and folds c.name,
// runnerChannel picks by c.name, addChannel's
// duplicate check is c.name === name, status / CLI /
// pairing print it raw). Beside one clean control, a
// channel stored with name 42 read back raw and
// channelNameBlocker died on a raw TypeError; "" read
// back raw with a blank registry label; "Bad\nName!"
// and a 65-char name read back raw; null and an absent
// name read back raw, unnamed at the channel seam. The
// readers now grade every record they return (a string
// matching the writers' own namePattern passes; shape
// only, never a value), after both doors' store-touch
// try closes, so a shape failure ledgers no
// channel-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-channel-name-shape-"));
}

function channelRow(over: Record<string, unknown> = {}): Channel {
  return {
    id: "c1", kind: "telegram", name: "Shape TG", profile: "trading",
    tokenEnv: "SAM_CHANNEL_SHAPE", ownerIds: [111], enabled: true, ...over,
  } as Channel;
}

/** Rewrite the stored name of the scratch root's one
 *  channel through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteName(root: string, name: unknown): void {
  const db = openDatabase(join(root, ".sam", "channels.db"));
  try {
    const row = db.prepare("SELECT id, data FROM channels").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (name === undefined) delete rec.name; else rec.name = name;
    db.prepare("UPDATE channels SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("channel-name-shape: the grade dies named on every misshapen name", () => {
  for (const bad of ["", "Bad\nName!", "Bad\tName", "Name!", "x".repeat(65), "Café TG", 42, 0, null, undefined, ["Shape TG"], {}]) {
    assert.throws(
      () => assertChannelName(channelRow({ name: bad })),
      /Channel name is not a valid channel name/,
    );
  }
  for (const good of ["Shape TG", "Dip Telegram", "a", "A".repeat(64), "Sam-2.0_x"]) {
    assert.doesNotThrow(() => assertChannelName(channelRow({ name: good })));
  }
});

test("channel-name-shape: the grade's error never carries the stored name value", () => {
  assert.throws(
    () => assertChannelName(channelRow({ name: "Bad\nName XYZ!" })),
    (error: unknown) => error instanceof Error && !error.message.includes("Bad"),
  );
  assert.throws(
    () => assertChannelName(channelRow({ name: 424242 })),
    (error: unknown) => error instanceof Error && !error.message.includes("424242"),
  );
});

test("channel-name-shape: misshapen rows die named at both read doors and ledger no channel-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    for (const bad of [42, "", "Bad\nName!", "x".repeat(65), null, undefined]) {
      rewriteName(root, bad);
      assert.throws(() => channels(root), /Channel name is not a valid channel name/);
      assert.throws(() => getChannel(root, channel.id), /Channel name is not a valid channel name/);
      assert.throws(() => runnerChannel(root, "telegram"), /Channel name is not a valid channel name/);
      assert.throws(() => channelNameBlocker(root, "Shape TG"), /Channel name is not a valid channel name/);
      assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-name-shape: writes that ride the lookup read die named instead of patching a misshapen record blind", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    rewriteName(root, 42);
    assert.throws(() => setChannelOwners(root, channel.id, [222]), /Channel name is not a valid channel name/);
    assert.throws(() => updateChannel(root, channel.id, { profile: "dip" }), /Channel name is not a valid channel name/);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-name-shape: the heartbeat channel gate keeps its shape-only degradation through the ONE exempt read", () => {
  const root = scratch();
  try {
    const good = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    const bad = addChannel(root, "telegram", "Second Channel", "trading", "SAM_CHANNEL_SECOND", []);
    const db = openDatabase(join(root, ".sam", "channels.db"));
    try {
      const row = db.prepare("SELECT data FROM channels WHERE id = ?").get(bad.id) as { data: string };
      const rec = JSON.parse(row.data) as Record<string, unknown>;
      rec.name = 42;
      db.prepare("UPDATE channels SET data = ? WHERE id = ?").run(JSON.stringify(rec), bad.id);
    } finally { db.close(); }
    // Operational doors die named on the same store.
    assert.throws(() => channels(root), /Channel name is not a valid channel name/);
    // The diagnostic gate (2026-12-04 design) still lists
    // the corrupt row shape-only, still resolves it by
    // exact id, and still corrects the good channel.
    const blocker = heartbeatChannelBlocker(root, "chan-gone")!;
    assert.match(blocker, /\(channel name is not a string\) \(/);
    assert.equal(heartbeatChannelBlocker(root, bad.id), null);
    assert.equal(heartbeatChannelId(root, bad.id), bad.id);
    assert.equal(heartbeatChannelBlocker(root, "Shape TG"), null);
    assert.equal(heartbeatChannelId(root, "Shape TG"), good.id);
    assert.match(heartbeatChannelBlocker(root, "shape tg") ?? "", /Did you mean "Shape TG"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-name-shape: clean channels read back exactly, name addressing keeps its exact semantics, and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(channels(root), []);
    assert.equal(getChannel(root, "nosuch"), null);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    assert.equal(getChannel(root, channel.id)?.name, "Shape TG");
    assert.equal(channelNameBlocker(root, "Shape TG"), null);
    assert.equal(channelNameBlocker(root, channel.id), null);
    assert.match(channelNameBlocker(root, "shape tg") ?? "", /Did you mean "Shape TG"/);
    assert.equal(runnerChannel(root, "telegram", "Shape TG").id, channel.id);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
