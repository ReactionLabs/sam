import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel } from "./channels.js";
import { assertBindingProfile, listBindings, resolveBindingProfile, setBinding, type Binding } from "./bindings.js";
import { openDatabase } from "./sqlite.js";

// Binding profile grading (gap found 2026-12-06,
// hourly run 16:04 EST, proven in that run's research):
// rowToBinding cast each stored row's JSON straight to
// Binding, so profile rode the fold ungraded while
// profile IS the binding's routing target - the
// resolver returns it raw to the Telegram and webhook
// bridges, which run the person's turn under it.
// Beside one clean control, bindings stored with
// profile "SAM" and 42 read back raw through
// listBindings and the resolver returned them as the
// bound peer's profile. The readers now grade every
// record they return (shape only, never the value),
// outside listBindings' store-touch try, so a shape
// failure ledgers no binding-failed line of its own;
// the resolver catches the grade like a failed read,
// ledgers ONE binding-failed resolve line, and falls
// back to the channel default.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-binding-profile-shape-"));
}

function bindingRow(over: Record<string, unknown> = {}): Binding {
  return {
    id: "b1", channelId: "c1", peer: null, profile: "trading",
    createdAt: "2026-12-06T00:00:00.000Z", ...over,
  } as Binding;
}

/** Rewrite the stored profile of the scratch root's
 *  one binding through raw SQL, the shape a pre-grade
 *  record or a hand edit leaves. */
function rewriteProfile(root: string, profile: unknown): void {
  const db = openDatabase(join(root, ".sam", "bindings.db"));
  try {
    const row = db.prepare("SELECT id, data FROM bindings").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.profile = profile;
    db.prepare("UPDATE bindings SET data = ? WHERE id = ?").run(JSON.stringify(rec), row.id);
  } finally { db.close(); }
}

test("binding-profile-shape: the grade dies named on every misshapen profile", () => {
  for (const bad of ["SAM", "Trading", "has space", "dot..name ", "", "-bad", "_bad", "a".repeat(65), 42, 0, null, undefined, true, ["trading"], { p: 1 }]) {
    assert.throws(
      () => assertBindingProfile(bindingRow({ profile: bad })),
      /Binding profile is not a valid binding profile/,
    );
  }
  for (const good of ["sam", "trading", "second-shift", "a", "a.b-c_d9"]) {
    assert.doesNotThrow(() => assertBindingProfile(bindingRow({ profile: good })));
  }
});

test("binding-profile-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertBindingProfile(bindingRow({ profile: "SecretProfileName" })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretProfileName"),
  );
});

test("binding-profile-shape: misshapen rows die named at the list read seam and ledger no binding-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    for (const bad of ["SAM", 42]) {
      rewriteProfile(root, bad);
      assert.throws(() => listBindings(root), /Binding profile is not a valid binding profile/);
      assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-profile-shape: the resolver falls back to the channel default and ledgers one resolve line instead of routing to a phantom", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewriteProfile(root, "SAM");
    const resolved = resolveBindingProfile(root, channel, 111);
    assert.equal(resolved.profile, "trading");
    assert.equal(resolved.via, "default");
    assert.equal(resolved.binding, null);
    const lines = readActivity(root, 100, { kind: "binding-failed" });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.summary, /^Binding resolve failed for channel Shape TG: /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-profile-shape: clean bindings read and resolve back exactly, and an absent store still reads empty", () => {
  const root = scratch();
  try {
    assert.deepEqual(listBindings(root), []);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111, 222]);
    setBinding(root, { channelId: channel.id, peer: null, profile: "researcher" });
    setBinding(root, { channelId: channel.id, peer: "111", profile: "second-shift" });
    assert.deepEqual(listBindings(root).map(b => b.profile), ["researcher", "second-shift"]);
    assert.equal(resolveBindingProfile(root, channel, 111).profile, "second-shift");
    assert.equal(resolveBindingProfile(root, channel, 222).profile, "researcher");
    assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
