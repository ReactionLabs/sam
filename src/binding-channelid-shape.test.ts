import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel } from "./channels.js";
import { assertBindingChannelId, listBindings, removeBinding, resolveBindingProfile, setBinding, updateBinding, type Binding } from "./bindings.js";
import { openDatabase } from "./sqlite.js";

// Binding channelId grading (gap found 2026-12-08,
// hourly run 08:04 EST, proven in that run's research):
// rowToBinding cast each stored row's JSON straight to
// Binding, so channelId rode the fold ungraded beside
// the profile grade while channelId IS the binding's
// routing source - findPairRow matches a stored binding
// to an incoming message by channelId. Beside one clean
// control, bindings stored with channelId 42, "", null,
// true, {}, [], or " spaced " read back raw through
// listBindings and the resolver silently fell back to
// the channel default for the bound peer on every one,
// and a re-set of the same pair over a stored 42
// stacked a second row instead of moving the rule. The
// readers now grade every record they return (shape
// only, never the value), outside listBindings'
// store-touch try, so a shape failure ledgers no
// binding-failed line of its own; the resolver catches
// the grade like a failed read, ledgers ONE
// binding-failed resolve line, and falls back to the
// channel default.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-binding-channelid-shape-"));
}

function bindingRow(over: Record<string, unknown> = {}): Binding {
  return {
    id: "b1", channelId: "c1", peer: null, profile: "trading",
    createdAt: "2026-12-08T00:00:00.000Z", ...over,
  } as Binding;
}

/** Rewrite the stored channelId of the scratch root's
 *  one binding through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteChannelId(root: string, channelId: unknown): void {
  const db = openDatabase(join(root, ".sam", "bindings.db"));
  try {
    const row = db.prepare("SELECT id, data FROM bindings").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.channelId = channelId;
    db.prepare("UPDATE bindings SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

function storedRowCount(root: string): number {
  const db = openDatabase(join(root, ".sam", "bindings.db"));
  try {
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM bindings").get() as { n: number };
    return n;
  } finally { db.close(); }
}

test("binding-channelid-shape: the grade dies named on every misshapen channelId", () => {
  for (const bad of [42, 0, "", " spaced ", "c1 ", " c1", null, undefined, true, ["c1"], { c: 1 }]) {
    assert.throws(
      () => assertBindingChannelId(bindingRow({ channelId: bad })),
      /Binding channelId is not a valid binding channelId/,
    );
  }
  for (const good of ["c1", "a", "3f6b8f2e-6f4d-4b1f-9c2a-1a2b3c4d5e6f"]) {
    assert.doesNotThrow(() => assertBindingChannelId(bindingRow({ channelId: good })));
  }
});

test("binding-channelid-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertBindingChannelId(bindingRow({ channelId: " SecretChannelId " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretChannelId"),
  );
});

test("binding-channelid-shape: misshapen rows die named at the list read seam and ledger no binding-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    for (const bad of [42, ""]) {
      rewriteChannelId(root, bad);
      assert.throws(() => listBindings(root), /Binding channelId is not a valid binding channelId/);
      assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-channelid-shape: the resolver falls back to the channel default and ledgers one resolve line instead of silently unrouting the person", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewriteChannelId(root, 42);
    const resolved = resolveBindingProfile(root, channel, 111);
    assert.equal(resolved.profile, "trading");
    assert.equal(resolved.via, "default");
    assert.equal(resolved.binding, null);
    const lines = readActivity(root, 100, { kind: "binding-failed" });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.summary, /^Binding resolve failed for channel Shape TG: /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-channelid-shape: a re-set over a misshapen stored channelId dies named at the pair seam instead of stacking a second rule", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewriteChannelId(root, 42);
    assert.throws(
      () => setBinding(root, { channelId: channel.id, peer: "111", profile: "second-shift" }),
      /Binding channelId is not a valid binding channelId/,
    );
    assert.equal(storedRowCount(root), 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-channelid-shape: the row seam dies named too, and clean bindings read and resolve back exactly", () => {
  const root = scratch();
  try {
    assert.deepEqual(listBindings(root), []);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111, 222]);
    const wide = setBinding(root, { channelId: channel.id, peer: null, profile: "researcher" });
    setBinding(root, { channelId: channel.id, peer: "111", profile: "second-shift" });
    assert.deepEqual(listBindings(root).map(b => b.channelId), [channel.id, channel.id]);
    assert.equal(resolveBindingProfile(root, channel, 111).profile, "second-shift");
    assert.equal(resolveBindingProfile(root, channel, 222).profile, "researcher");
    rewriteChannelId(root, null);
    assert.throws(() => updateBinding(root, wide.id, { peer: "222" }), /Binding channelId is not a valid binding channelId/);
    assert.throws(() => removeBinding(root, wide.id), /Binding channelId is not a valid binding channelId/);
    assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
