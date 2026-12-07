import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel, assertChannelEnabled, channels, getChannel, runnerChannel, setChannelOwners, updateChannel, type Channel } from "./channels.js";
import { openDatabase } from "./sqlite.js";

// Channel enabled grading (gap found 2026-12-06,
// hourly run 19:04 EST, proven in that run's research):
// rowToChannel cast each stored row's JSON straight to
// Channel, so enabled rode the fold ungraded while
// enabled IS the channel's on/off switch, read by every
// consumer by truthiness. Beside one clean control, a
// channel stored with enabled "false" and with enabled
// 42 read back raw through channels() and getChannel(),
// and runnerChannel picked it as enabled in both cases.
// The readers now grade every record they return (a
// real boolean passes; shape only, never the value),
// after both doors' store-touch try closes, so a shape
// failure ledgers no channel-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-channel-enabled-shape-"));
}

function channelRow(over: Record<string, unknown> = {}): Channel {
  return {
    id: "c1", kind: "telegram", name: "Shape TG", profile: "trading",
    tokenEnv: "SAM_CHANNEL_SHAPE", ownerIds: [111], enabled: true, ...over,
  } as Channel;
}

/** Rewrite the stored enabled of the scratch root's
 *  one channel through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteEnabled(root: string, enabled: unknown): void {
  const db = openDatabase(join(root, ".sam", "channels.db"));
  try {
    const row = db.prepare("SELECT id, data FROM channels").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (enabled === undefined) delete rec.enabled; else rec.enabled = enabled;
    db.prepare("UPDATE channels SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("channel-enabled-shape: the grade dies named on every misshapen enabled", () => {
  for (const bad of ["false", "true", "", 42, 0, 1, null, undefined, ["true"], { on: true }]) {
    assert.throws(
      () => assertChannelEnabled(channelRow({ enabled: bad })),
      /Channel enabled is not a boolean/,
    );
  }
  for (const good of [true, false]) {
    assert.doesNotThrow(() => assertChannelEnabled(channelRow({ enabled: good })));
  }
});

test("channel-enabled-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertChannelEnabled(channelRow({ enabled: "SecretEnabledValue" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretEnabledValue"),
  );
});

test("channel-enabled-shape: misshapen rows die named at both read doors and ledger no channel-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    for (const bad of ["false", 42, null]) {
      rewriteEnabled(root, bad);
      assert.throws(() => channels(root), /Channel enabled is not a boolean/);
      assert.throws(() => getChannel(root, channel.id), /Channel enabled is not a boolean/);
      assert.throws(() => runnerChannel(root, "telegram"), /Channel enabled is not a boolean/);
      assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-enabled-shape: writes that ride the lookup read die named instead of patching a misshapen record blind", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    rewriteEnabled(root, "false");
    assert.throws(() => setChannelOwners(root, channel.id, [222]), /Channel enabled is not a boolean/);
    assert.throws(() => updateChannel(root, channel.id, { name: "Renamed" }), /Channel enabled is not a boolean/);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-enabled-shape: clean channels read back exactly, a boolean false still reads disabled, and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(channels(root), []);
    assert.equal(getChannel(root, "nosuch"), null);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111, 222]);
    assert.equal(getChannel(root, channel.id)?.enabled, true);
    assert.equal(runnerChannel(root, "telegram").id, channel.id);
    rewriteEnabled(root, false);
    assert.equal(channels(root)[0]?.enabled, false);
    assert.equal(getChannel(root, channel.id)?.enabled, false);
    assert.throws(() => runnerChannel(root, "telegram"), /No enabled telegram channel configured/);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
