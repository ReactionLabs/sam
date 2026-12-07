import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel, assertChannelTokenEnv, channels, getChannel, runnerChannel, setChannelOwners, updateChannel, type Channel } from "./channels.js";
import { openDatabase } from "./sqlite.js";

// Channel token env grading (gap found 2026-12-06,
// hourly run 21:04 EST, proven in that run's research):
// rowToChannel cast each stored row's JSON straight to
// Channel, so tokenEnv rode the fold ungraded while
// tokenEnv IS the credential lookup key every channel
// consumer resolves against the process environment.
// Beside one clean control, a channel stored with
// tokenEnv "OTHER_SECRET" read back raw and the env
// lookup yielded that other secret's value; "PATH"
// resolved the same way; a lowercase name resolved to
// nothing; 42, null, and an absent tokenEnv read back
// raw, unnamed at the channel seam. The readers now
// grade every record they return (a string matching
// the writers' own envPattern passes; shape only,
// never a value), after both doors' store-touch try
// closes, so a shape failure ledgers no channel-failed
// line of its own.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-channel-tokenenv-shape-"));
}

function channelRow(over: Record<string, unknown> = {}): Channel {
  return {
    id: "c1", kind: "telegram", name: "Shape TG", profile: "trading",
    tokenEnv: "SAM_CHANNEL_SHAPE", ownerIds: [111], enabled: true, ...over,
  } as Channel;
}

/** Rewrite the stored tokenEnv of the scratch root's
 *  one channel through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteTokenEnv(root: string, tokenEnv: unknown): void {
  const db = openDatabase(join(root, ".sam", "channels.db"));
  try {
    const row = db.prepare("SELECT id, data FROM channels").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    if (tokenEnv === undefined) delete rec.tokenEnv; else rec.tokenEnv = tokenEnv;
    db.prepare("UPDATE channels SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("channel-tokenenv-shape: the grade dies named on every misshapen token env", () => {
  for (const bad of ["OTHER_SECRET", "PATH", "sam_channel_shape", "SAM_CHANNEL", "SAM_CHANNEL_", "SAM_CHANNEL_shape", "SAM_CHANNEL SHAPE", "", 42, 0, null, undefined, ["SAM_CHANNEL_SHAPE"], {}]) {
    assert.throws(
      () => assertChannelTokenEnv(channelRow({ tokenEnv: bad })),
      /Channel token env is not a valid channel token env/,
    );
  }
  for (const good of ["SAM_CHANNEL_SHAPE", "SAM_CHANNEL_TG_MAIN", "SAM_CHANNEL_A1_2"]) {
    assert.doesNotThrow(() => assertChannelTokenEnv(channelRow({ tokenEnv: good })));
  }
});

test("channel-tokenenv-shape: the grade's error never carries the stored token env value", () => {
  assert.throws(
    () => assertChannelTokenEnv(channelRow({ tokenEnv: "OTHER_SECRET_XYZ" })),
    (error: unknown) => error instanceof Error && !error.message.includes("OTHER_SECRET_XYZ"),
  );
  assert.throws(
    () => assertChannelTokenEnv(channelRow({ tokenEnv: "sam_channel_xyz" })),
    (error: unknown) => error instanceof Error && !error.message.includes("sam_channel_xyz"),
  );
});

test("channel-tokenenv-shape: misshapen rows die named at both read doors and ledger no channel-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    for (const bad of ["OTHER_SECRET", "sam_channel_shape", 42, null, undefined]) {
      rewriteTokenEnv(root, bad);
      assert.throws(() => channels(root), /Channel token env is not a valid channel token env/);
      assert.throws(() => getChannel(root, channel.id), /Channel token env is not a valid channel token env/);
      assert.throws(() => runnerChannel(root, "telegram"), /Channel token env is not a valid channel token env/);
      assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-tokenenv-shape: writes that ride the lookup read die named instead of patching a misshapen record blind", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    rewriteTokenEnv(root, "OTHER_SECRET");
    assert.throws(() => setChannelOwners(root, channel.id, [222]), /Channel token env is not a valid channel token env/);
    assert.throws(() => updateChannel(root, channel.id, { name: "Renamed" }), /Channel token env is not a valid channel token env/);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel-tokenenv-shape: clean channels read back exactly, the env lookup keeps its exact semantics, and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(channels(root), []);
    assert.equal(getChannel(root, "nosuch"), null);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111222]);
    const read = getChannel(root, channel.id);
    assert.equal(read?.tokenEnv, "SAM_CHANNEL_SHAPE");
    process.env.SAM_CHANNEL_SHAPE = "the-channel-token";
    assert.equal(process.env[read!.tokenEnv], "the-channel-token");
    delete process.env.SAM_CHANNEL_SHAPE;
    assert.equal(process.env[read!.tokenEnv], undefined);
    assert.equal(runnerChannel(root, "telegram").id, channel.id);
    assert.equal(readActivity(root, 100, { kind: "channel-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
