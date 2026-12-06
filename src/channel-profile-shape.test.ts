import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { resolveBindingProfile } from "./bindings.js";
import { addChannel, assertChannelProfile, channels, getChannel, setChannelOwners, updateChannel, type Channel } from "./channels.js";
import { openDatabase } from "./sqlite.js";

// Channel profile grading (gap found 2026-12-06,
// hourly run 17:04 EST, proven in that run's research):
// rowToChannel cast each stored row's JSON straight to
// Channel, so profile rode the fold ungraded while
// profile IS the channel's routing target -
// resolveBindingProfile falls back to it when no
// binding names the peer, and the bridges run the
// person's turn under it. Beside one clean control,
// channels stored with profile "SAM" and 42 read back
// raw through channels() and getChannel() and the
// resolver returned them as the default profile. The
// readers now grade every record they return (shape
// only, never the value), outside both doors'
// store-touch try, so a shape failure ledgers no
// channel-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-channel-profile-shape-"));
}

function channelRow(over: Record<string, unknown> = {}): Channel {
  return {
    id: "c1", kind: "telegram", name: "Shape TG", profile: "trading",
    tokenEnv: "SAM_CHANNEL_SHAPE", ownerIds: [111], enabled: true, ...over,
  } as Channel;
}

/** Rewrite the stored profile of the scratch root's
 *  one channel through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteProfile(root: string, profile: unknown): void {
  const db = openDatabase(join(root, ".sam", "channels.db"));
  try {
    const row = db.prepare("SELECT id, data FROM channels").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.profile = profile;
    db.prepare("UPDATE channels SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("channel-profile-shape: the grade dies named on every misshapen profile", () => {
  for (const bad of ["SAM", "Trading", "has space", "dot..name ", "", "-bad", "_bad", "a".repeat(65), 42, 0, null, undefined, true, ["trading"], { p: 1 }]) {
    assert.throws(
      () => assertChannelProfile(channelRow({ profile: bad })),
      /Channel profile is not a valid channel profile/,
    );
  }
  for (const good of ["sam", "trading", "second-shift", "a", "a.b-c_d9"]) {
    assert.doesNotThrow(() => assertChannelProfile(channelRow({ profile: good })));
  }
});

test("channel-profile-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertChannelProfile(channelRow({ profile: "SecretProfileName" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretProfileName"),
  );
});

test("channel-profile-shape: misshapen rows die named at both read doors and ledger no channel-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    for (const bad of ["SAM", 42]) {
      rewriteProfile(root, bad);
      assert.throws(() => channels(root), /Channel profile is not a valid channel profile/);
      assert.throws(() => getChannel(root, channel.id), /Channel profile is not a valid channel profile/);
      assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-profile-shape: writes that ride the lookup read die named instead of patching a misshapen record blind", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    rewriteProfile(root, "SAM");
    assert.throws(() => setChannelOwners(root, channel.id, [222]), /Channel profile is not a valid channel profile/);
    assert.throws(() => updateChannel(root, channel.id, { name: "Renamed" }), /Channel profile is not a valid channel profile/);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-profile-shape: clean channels read and resolve back exactly, and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(channels(root), []);
    assert.equal(getChannel(root, "nosuch"), null);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111, 222]);
    addChannel(root, "webhook", "Shape Hook", "second-shift", "SAM_CHANNEL_HOOK", []);
    assert.deepEqual(channels(root).map(c => c.profile), ["trading", "second-shift"]);
    assert.equal(getChannel(root, channel.id)?.profile, "trading");
    const resolved = resolveBindingProfile(root, channel, 999);
    assert.equal(resolved.profile, "trading");
    assert.equal(resolved.via, "default");
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
