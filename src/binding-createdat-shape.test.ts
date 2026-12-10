import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel } from "./channels.js";
import { assertBindingCreatedAt, listBindings, removeBinding, resolveBindingProfile, setBinding, updateBinding, type Binding } from "./bindings.js";
import { openDatabase } from "./sqlite.js";

// Binding createdAt grading (gap found 2026-12-08, hourly
// run 11:04 EST, proven in that run's research): rowToBinding
// cast each stored row's JSON straight to Binding, so
// createdAt rode the fold ungraded beside the profile,
// channelId, id, and peer grades while createdAt IS the
// binding's birth stamp, returned raw into the CLI bindings
// view and the dashboard status payload. Beside one clean
// control, bindings stored with createdAt 42, "",
// "not-a-date", null, true, {}, [], or an impossible
// calendar date read back raw through listBindings, and
// the resolver returned the bound profile via peer on
// every one. The readers now grade every record they
// return (a string with a finite Date.parse, the writers'
// shape; shape only, never the value), outside
// listBindings' store-touch try, so a shape failure
// ledgers no binding-failed line of its own; the resolver
// catches the grade like a failed read, ledgers ONE
// binding-failed resolve line, and falls back to the
// channel default. This closes the bindings registry
// grading series: profile, channelId, id, peer, createdAt.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-binding-createdat-shape-"));
}

function bindingRow(over: Record<string, unknown> = {}): Binding {
  return {
    id: "b1", channelId: "c1", peer: "111", profile: "trading",
    createdAt: "2026-12-08T00:00:00.000Z", ...over,
  } as Binding;
}

/** Rewrite the stored createdAt inside the scratch root's
 *  one binding's JSON through raw SQL, the shape a
 *  pre-grade record or a hand edit of the data column
 *  leaves. */
function rewriteCreatedAt(root: string, createdAt: unknown): void {
  const db = openDatabase(join(root, ".sam", "bindings.db"));
  try {
    const row = db.prepare("SELECT id, data FROM bindings").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.createdAt = createdAt;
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

test("binding-createdat-shape: the grade dies named on every misshapen createdAt and passes clean stamps", () => {
  for (const bad of [42, 0, "", "not-a-date", "2026-13-45T99:99:99Z", undefined, null, true, ["2026-12-08"], { at: 1 }]) {
    assert.throws(
      () => assertBindingCreatedAt(bindingRow({ createdAt: bad })),
      /Binding createdAt is not a valid timestamp/,
    );
  }
  for (const good of ["2026-12-08T00:00:00.000Z", "2026-12-08", "2026-12-08T16:05:21.247Z"]) {
    assert.doesNotThrow(() => assertBindingCreatedAt(bindingRow({ createdAt: good })));
  }
});

test("binding-createdat-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertBindingCreatedAt(bindingRow({ createdAt: "SecretStampValue" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretStampValue"),
  );
});

test("binding-createdat-shape: misshapen rows die named at the list read seam and ledger no binding-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    for (const bad of [42, "not-a-date"]) {
      rewriteCreatedAt(root, bad);
      assert.throws(() => listBindings(root), /Binding createdAt is not a valid timestamp/);
      assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-createdat-shape: the resolver falls back to the channel default and ledgers one resolve line instead of routing on a garbage stamp", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewriteCreatedAt(root, 42);
    const resolved = resolveBindingProfile(root, channel, 111);
    assert.equal(resolved.profile, "trading");
    assert.equal(resolved.via, "default");
    assert.equal(resolved.binding, null);
    const lines = readActivity(root, 100, { kind: "binding-failed" });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.summary, /^Binding resolve failed for channel Shape TG: /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-createdat-shape: an update over a misshapen stored createdAt dies named at the row seam instead of returning the phantom", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    const made = setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewriteCreatedAt(root, "not-a-date");
    assert.throws(
      () => updateBinding(root, made.id, { profile: "second-shift" }),
      /Binding createdAt is not a valid timestamp/,
    );
    assert.equal(storedRow(root).createdAt, "not-a-date");
    assert.equal(storedRow(root).profile, "researcher");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-createdat-shape: the pair seam dies named too, and clean bindings read, update, and resolve back exactly", () => {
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
    rewriteCreatedAt(root, 42);
    assert.throws(
      () => setBinding(root, { channelId: channel.id, peer: "111", profile: "second-shift" }),
      /Binding createdAt is not a valid timestamp/,
    );
    assert.throws(() => removeBinding(root, wide.id), /Binding createdAt is not a valid timestamp/);
    assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
