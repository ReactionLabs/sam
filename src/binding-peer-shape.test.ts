import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel } from "./channels.js";
import { assertBindingPeer, listBindings, removeBinding, resolveBindingProfile, setBinding, updateBinding, type Binding } from "./bindings.js";
import { openDatabase } from "./sqlite.js";

// Binding peer grading (gap found 2026-12-08, hourly run
// 10:04 EST, proven in that run's research): rowToBinding
// cast each stored row's JSON straight to Binding, so
// peer rode the fold ungraded beside the profile,
// channelId, and id grades while peer IS the binding's
// person key - resolveBindingProfile matches on it and
// findPairRow matches the pair setBinding moves. Beside
// one clean control, bindings stored with peer 42, "",
// " 111 ", "111 ", true, {}, [], a 129-char string, or a
// control-char string read back raw through listBindings,
// the resolver silently fell back to the channel default
// on every one, an update returned the phantom peer, and
// a re-set over a stored peer 42 stacked a second row.
// The readers now grade every record they return (null
// passes as the channel-wide rule; shape only, never the
// value), outside listBindings' store-touch try, so a
// shape failure ledgers no binding-failed line of its
// own; the resolver catches the grade like a failed
// read, ledgers ONE binding-failed resolve line, and
// falls back to the channel default.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-binding-peer-shape-"));
}

function bindingRow(over: Record<string, unknown> = {}): Binding {
  return {
    id: "b1", channelId: "c1", peer: "111", profile: "trading",
    createdAt: "2026-12-08T00:00:00.000Z", ...over,
  } as Binding;
}

/** Rewrite the stored peer inside the scratch root's one
 *  binding's JSON through raw SQL, the shape a pre-grade
 *  record or a hand edit of the data column leaves. */
function rewritePeer(root: string, peer: unknown): void {
  const db = openDatabase(join(root, ".sam", "bindings.db"));
  try {
    const row = db.prepare("SELECT id, data FROM bindings").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.peer = peer;
    db.prepare("UPDATE bindings SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

function storedRow(root: string): Record<string, unknown> {
  const db = openDatabase(join(root, ".sam", "bindings.db"));
  try {
    const row = db.prepare("SELECT data FROM bindings").get() as { data: string };
    return JSON.parse(row.data) as Record<string, unknown>;
  } finally { db.close(); }
}

test("binding-peer-shape: the grade dies named on every misshapen peer and passes null and clean peers", () => {
  for (const bad of [42, 0, "", " spaced ", "p1 ", " p1", undefined, true, ["p1"], { p: 1 }, "a".repeat(129), "bad\u0001peer", "bad\u007fpeer"]) {
    assert.throws(
      () => assertBindingPeer(bindingRow({ peer: bad })),
      /Binding peer is not a valid binding peer/,
    );
  }
  for (const good of [null, "111", "a", "a".repeat(128), "caller-name_1"]) {
    assert.doesNotThrow(() => assertBindingPeer(bindingRow({ peer: good })));
  }
});

test("binding-peer-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertBindingPeer(bindingRow({ peer: " SecretPeerId " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretPeerId"),
  );
});

test("binding-peer-shape: misshapen rows die named at the list read seam and ledger no binding-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    for (const bad of [42, " 111 "]) {
      rewritePeer(root, bad);
      assert.throws(() => listBindings(root), /Binding peer is not a valid binding peer/);
      assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-peer-shape: the resolver falls back to the channel default and ledgers one resolve line instead of silently unrouting the person", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewritePeer(root, 42);
    const resolved = resolveBindingProfile(root, channel, 111);
    assert.equal(resolved.profile, "trading");
    assert.equal(resolved.via, "default");
    assert.equal(resolved.binding, null);
    const lines = readActivity(root, 100, { kind: "binding-failed" });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.summary, /^Binding resolve failed for channel Shape TG: /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-peer-shape: an update over a misshapen stored peer dies named at the row seam instead of returning the phantom", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    const made = setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewritePeer(root, " 111 ");
    assert.throws(
      () => updateBinding(root, made.id, { profile: "second-shift" }),
      /Binding peer is not a valid binding peer/,
    );
    assert.equal(storedRow(root).peer, " 111 ");
    assert.equal(storedRow(root).profile, "researcher");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-peer-shape: the pair seam dies named too, and clean bindings (peer and channel-wide) read, update, and resolve back exactly", () => {
  const root = scratch();
  try {
    assert.deepEqual(listBindings(root), []);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111, 222]);
    const wide = setBinding(root, { channelId: channel.id, peer: null, profile: "researcher" });
    setBinding(root, { channelId: channel.id, peer: "111", profile: "second-shift" });
    assert.equal(listBindings(root).length, 2);
    assert.equal(resolveBindingProfile(root, channel, 111).profile, "second-shift");
    assert.equal(resolveBindingProfile(root, channel, 999).profile, "researcher");
    const moved = updateBinding(root, wide.id, { peer: "222" });
    assert.equal(moved?.peer, "222");
    assert.equal(resolveBindingProfile(root, channel, 222).profile, "researcher");
    rewritePeer(root, 42);
    assert.throws(
      () => setBinding(root, { channelId: channel.id, peer: "111", profile: "second-shift" }),
      /Binding peer is not a valid binding peer/,
    );
    assert.throws(() => removeBinding(root, wide.id), /Binding peer is not a valid binding peer/);
    assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
