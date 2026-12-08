import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { addChannel } from "./channels.js";
import { assertBindingId, listBindings, removeBinding, resolveBindingProfile, setBinding, updateBinding, type Binding } from "./bindings.js";
import { openDatabase } from "./sqlite.js";

// Binding id grading (gap found 2026-12-08, hourly run
// 09:04 EST, proven in that run's research): rowToBinding
// cast each stored row's JSON straight to Binding, so id
// rode the fold ungraded beside the profile and
// channelId grades while id IS the binding's key -
// updateBinding pins it as the row's identity and
// updateBindingRow matches its UPDATE by it. Beside one
// clean control, bindings stored with id 42, "", null,
// true, {}, [], or " spaced " read back raw through
// listBindings, an update by the row's real key over a
// stored 42 returned the phantom record while its UPDATE
// matched no row, and over {} / [] the same update died
// on raw SQLite binding errors. The readers now grade
// every record they return (shape only, never the
// value), outside listBindings' store-touch try, so a
// shape failure ledgers no binding-failed line of its
// own; the resolver catches the grade like a failed
// read, ledgers ONE binding-failed resolve line, and
// falls back to the channel default.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-binding-id-shape-"));
}

function bindingRow(over: Record<string, unknown> = {}): Binding {
  return {
    id: "b1", channelId: "c1", peer: null, profile: "trading",
    createdAt: "2026-12-08T00:00:00.000Z", ...over,
  } as Binding;
}

/** Rewrite the stored id inside the scratch root's one
 *  binding's JSON through raw SQL (the table key keeps
 *  the minted UUID), the shape a pre-grade record or a
 *  hand edit of the data column leaves. */
function rewriteId(root: string, id: unknown): void {
  const db = openDatabase(join(root, ".sam", "bindings.db"));
  try {
    const row = db.prepare("SELECT id, data FROM bindings").get() as { id: string; data: string };
    const rec = JSON.parse(row.data) as Record<string, unknown>;
    rec.id = id;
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

test("binding-id-shape: the grade dies named on every misshapen id", () => {
  for (const bad of [42, 0, "", " spaced ", "b1 ", " b1", null, undefined, true, ["b1"], { b: 1 }]) {
    assert.throws(
      () => assertBindingId(bindingRow({ id: bad })),
      /Binding id is not a valid binding id/,
    );
  }
  for (const good of ["b1", "a", "3f6b8f2e-6f4d-4b1f-9c2a-1a2b3c4d5e6f"]) {
    assert.doesNotThrow(() => assertBindingId(bindingRow({ id: good })));
  }
});

test("binding-id-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertBindingId(bindingRow({ id: " SecretBindingId " })),
    (error: unknown) => error instanceof Error && !error.message.includes("SecretBindingId"),
  );
});

test("binding-id-shape: misshapen rows die named at the list read seam and ledger no binding-failed line of their own", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    for (const bad of [42, ""]) {
      rewriteId(root, bad);
      assert.throws(() => listBindings(root), /Binding id is not a valid binding id/);
      assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-id-shape: the resolver falls back to the channel default and ledgers one resolve line instead of routing on a keyless rule", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewriteId(root, 42);
    const resolved = resolveBindingProfile(root, channel, 111);
    assert.equal(resolved.profile, "trading");
    assert.equal(resolved.via, "default");
    assert.equal(resolved.binding, null);
    const lines = readActivity(root, 100, { kind: "binding-failed" });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.summary, /^Binding resolve failed for channel Shape TG: /);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-id-shape: an update over a misshapen stored id dies named at the row seam instead of silently no-oping", () => {
  const root = scratch();
  try {
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111]);
    const made = setBinding(root, { channelId: channel.id, peer: "111", profile: "researcher" });
    rewriteId(root, 42);
    assert.throws(
      () => updateBinding(root, made.id, { peer: "222" }),
      /Binding id is not a valid binding id/,
    );
    assert.equal(storedRow(root).peer, "111");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("binding-id-shape: the pair seam dies named too, and clean bindings read, update, and resolve back exactly", () => {
  const root = scratch();
  try {
    assert.deepEqual(listBindings(root), []);
    const channel = addChannel(root, "telegram", "Shape TG", "trading", "SAM_CHANNEL_SHAPE", [111, 222]);
    const wide = setBinding(root, { channelId: channel.id, peer: null, profile: "researcher" });
    setBinding(root, { channelId: channel.id, peer: "111", profile: "second-shift" });
    assert.equal(listBindings(root).length, 2);
    assert.ok(listBindings(root).every(b => typeof b.id === "string" && b.id.length > 0));
    assert.equal(resolveBindingProfile(root, channel, 111).profile, "second-shift");
    const moved = updateBinding(root, wide.id, { peer: "222" });
    assert.equal(moved?.id, wide.id);
    assert.equal(resolveBindingProfile(root, channel, 222).profile, "researcher");
    rewriteId(root, null);
    assert.throws(
      () => setBinding(root, { channelId: channel.id, peer: "111", profile: "second-shift" }),
      /Binding id is not a valid binding id/,
    );
    assert.throws(() => removeBinding(root, wide.id), /Binding id is not a valid binding id/);
    assert.equal(readActivity(root, 100, { kind: "binding-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
