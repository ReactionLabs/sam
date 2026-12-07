import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel, assertChannelOwners, channels, getChannel, runnerChannel, setChannelOwners, updateChannel, type Channel } from "./channels.js";
import { openDatabase } from "./sqlite.js";

// Channel owner list grading (gap found 2026-12-06,
// hourly run 20:04 EST, proven in that run's research):
// rowToChannel cast each stored row's JSON straight to
// Channel, so ownerIds rode the fold ungraded while
// ownerIds IS the fail-closed allowlist every Telegram
// message is checked against. Beside one clean control,
// a channel stored with ownerIds "111222" (a bare
// string) read back raw and includes() became substring
// matching - strangers 112 and 222 both read as owners;
// ["111222"] read the real owner as a stranger; 42 and
// an absent ownerIds died as raw TypeErrors at the
// consumers. The readers now grade every record they
// return (an array of at most 64 positive safe integers
// passes; shape only, never a value), after both doors'
// store-touch try closes, so a shape failure ledgers no
// channel-failed line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-channel-owners-shape-"));
}

function channelRow(over: Record<string, unknown> = {}): Channel {
  return {
    id: "c1", kind: "telegram", name: "Shape TG", profile: "trading",
    tokenEnv: "SAM_CHANNEL_SHAPE", ownerIds: [111], enabled: true, ...over,
  } as Channel;
}

/** Rewrite the stored ownerIds of the scratch root's
 *  one channel through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteOwners(root: string, ownerIds: unknown): void {
  const db = openDatabase(join(root, ".sam", "channels.db"));
  try {
    const row = db.prepare("SELECT id, data FROM channels").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (ownerIds === undefined) delete rec.ownerIds; else rec.ownerIds = ownerIds;
    db.prepare("UPDATE channels SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("channel-owners-shape: the grade dies named on every misshapen owner list", () => {
  for (const bad of ["111222", "", 42, 0, null, undefined, ["111222"], [111, "222"], [0], [-5], [1.5], [Number.MAX_SAFE_INTEGER + 1], [null], [{}], Array.from({ length: 65 }, (_, i) => i + 1)]) {
    assert.throws(
      () => assertChannelOwners(channelRow({ ownerIds: bad })),
      /Channel owner list is not a valid owner list/,
    );
  }
  for (const good of [[], [111], [111, 222], [111, 111], Array.from({ length: 64 }, (_, i) => i + 1)]) {
    assert.doesNotThrow(() => assertChannelOwners(channelRow({ ownerIds: good })));
  }
});

test("channel-owners-shape: the grade's error never carries a stored owner id", () => {
  assert.throws(
    () => assertChannelOwners(channelRow({ ownerIds: "987654321" })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654321"),
  );
  assert.throws(
    () => assertChannelOwners(channelRow({ ownerIds: [987654321, "x"] })),
    (error: unknown) => error instanceof Error && !error.message.includes("987654321"),
  );
});

test("channel-owners-shape: misshapen rows die named at both read doors and ledger no channel-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    for (const bad of ["111222", ["111222"], 42, null, undefined]) {
      rewriteOwners(root, bad);
      assert.throws(() => channels(root), /Channel owner list is not a valid owner list/);
      assert.throws(() => getChannel(root, channel.id), /Channel owner list is not a valid owner list/);
      assert.throws(() => runnerChannel(root, "telegram"), /Channel owner list is not a valid owner list/);
      assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-owners-shape: writes that ride the lookup read die named instead of patching a misshapen record blind", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    rewriteOwners(root, "111222");
    assert.throws(() => setChannelOwners(root, channel.id, [222]), /Channel owner list is not a valid owner list/);
    assert.throws(() => updateChannel(root, channel.id, { name: "Renamed" }), /Channel owner list is not a valid owner list/);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-owners-shape: clean channels read back exactly, the owner check keeps its exact semantics, and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(channels(root), []);
    assert.equal(getChannel(root, "nosuch"), null);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    const read = getChannel(root, channel.id);
    assert.deepEqual(read?.ownerIds, [111222]);
    assert.equal(read?.ownerIds.includes(111222), true);
    assert.equal(read?.ownerIds.includes(112), false);
    assert.equal(read?.ownerIds.includes(222), false);
    assert.equal(runnerChannel(root, "telegram").id, channel.id);
    rewriteOwners(root, []);
    assert.deepEqual(channels(root)[0]?.ownerIds, []);
    rewriteOwners(root, [111222, 111222]);
    assert.deepEqual(channels(root)[0]?.ownerIds, [111222, 111222]);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
