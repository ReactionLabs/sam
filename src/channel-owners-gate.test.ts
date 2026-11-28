import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addChannel, channelNameBlocker, channels, setChannelOwners } from "./channels.js";
import { findChannel } from "./pairing.js";

// The channel owners gate: `channels owners` is the door that
// decides WHO may talk to SAM on a channel, and it was the one
// channel door that never read the registry through its ONE
// source - it took a raw id straight into setChannelOwners, so
// the channel's NAME (the handle every sibling door accepts:
// pair / redeem / remove / bind / resolve all take <idOrName>
// through findChannel) dead-ended on the bare "Channel not
// found", naming no registry and offering no fold correction.
// The CLI door now resolves through findChannel before anything
// is set and sets owners by the resolved id, so a refusal is
// channelNameBlocker's text exactly. setChannelOwners keeps its
// throwing contract for internal callers (pairing redemption
// calls it by a resolved id it already holds).

function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "sam-channel-owners-gate-"));
  addChannel(root, "telegram", "Dip Telegram", "trading", "SAM_CHANNEL_DIP");
  addChannel(root, "webhook", "owner-alerts", "sam", "SAM_CHANNEL_ALERTS");
  return root;
}

test("channel owners gate: the door resolves a channel by name and sets owners by the resolved id", () => {
  const root = fresh();
  try {
    const resolved = findChannel(root, "Dip Telegram");
    const updated = setChannelOwners(root, resolved.id, [111, 222]);
    assert.deepEqual(updated.ownerIds, [111, 222]);
    assert.deepEqual(channels(root).find(c => c.name === "Dip Telegram")!.ownerIds, [111, 222]);
    assert.deepEqual(channels(root).find(c => c.name === "owner-alerts")!.ownerIds, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel owners gate: the door resolves a channel by id exactly as before", () => {
  const root = fresh();
  try {
    const id = findChannel(root, "owner-alerts").id;
    const updated = setChannelOwners(root, findChannel(root, id).id, [42]);
    assert.deepEqual(updated.ownerIds, [42]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel owners gate: a folded name is refused with the correction and nothing is set", () => {
  const root = fresh();
  try {
    assert.throws(
      () => findChannel(root, "dip telegram"),
      (e: unknown) => e instanceof Error && e.message === channelNameBlocker(root, "dip telegram"),
    );
    assert.match(channelNameBlocker(root, "dip telegram")!, /Did you mean "Dip Telegram"/);
    assert.deepEqual(channels(root).find(c => c.name === "Dip Telegram")!.ownerIds, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel owners gate: an unknown name refuses naming the registry and nothing is set", () => {
  const root = fresh();
  try {
    const blocker = channelNameBlocker(root, "nope");
    assert.match(blocker!, /^Channel not found: "nope"\. Channels: Dip Telegram \(.+\), owner-alerts \(.+\)$/);
    assert.throws(() => findChannel(root, "nope"), (e: unknown) => e instanceof Error && e.message === blocker);
    assert.ok(channels(root).every(c => c.ownerIds.length === 0));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel owners gate: setChannelOwners keeps its throwing contract for internal callers", () => {
  const root = fresh();
  try {
    assert.throws(() => setChannelOwners(root, "no-such-id", [1]), /Channel not found/);
    assert.throws(() => setChannelOwners(root, findChannel(root, "Dip Telegram").id, [0]), /Invalid owner list/);
    assert.deepEqual(channels(root).find(c => c.name === "Dip Telegram")!.ownerIds, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
