import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import { assertPreferenceHits, PreferenceStore, type Preference } from "./preferences.js";

// Preference hits grading (gap found 2026-12-05, hourly
// run 21:04 EST, proven in that run's research): every
// PreferenceStore read cast its rows straight to
// Preference, so a stored hits rode the fold ungraded
// while hits IS the promotion bound to standing law.
// Beside one clean noted preference (hits 1), hits stored
// as the TEXT "abc" satisfied the promotion query's
// hits >= 3 in SQL itself (SQLite type ordering ranks
// every TEXT above every INTEGER), so one note promoted
// straight to law; note() on the same record returned
// hits "abc1" while the store's hits = hits + 1 wrote 1.
// The readers now grade every record they return or act
// on, promote grades before any update, and the grade
// rides the store's validation exemption - a shape
// failure is not a store failure, so no
// preference-store-failed line is ledgered for it. The
// stored value never enters the error: it is the owner's
// record, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-preference-hits-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "pref-1", profile: "sam", statement: "quiet mornings", kind: "like",
    status: "noted", hits: 1, source: "proof",
    created_at: "2026-12-05T00:00:00.000Z", updated_at: "2026-12-05T00:00:00.000Z",
    ...over,
  };
}

/** Rewrite one stored count the way a pre-grade record
 *  or a hand edit of preferences.db leaves it. */
function poisonHits(root: string, id: string, hits: unknown): void {
  const db = openDatabase(join(root, ".sam", "preferences.db"));
  try { db.prepare("UPDATE preferences SET hits=? WHERE id=?").run(hits as never, id); }
  finally { db.close(); }
}

function storedRow(root: string, id: string): { hits: unknown; status: string } {
  const db = openDatabase(join(root, ".sam", "preferences.db"));
  try { return db.prepare("SELECT hits, status FROM preferences WHERE id=?").get(id) as { hits: unknown; status: string }; }
  finally { db.close(); }
}

test("preference-hits-shape: the grade dies named on every count that is not a non-negative integer, and never carries the stored value", () => {
  for (const bad of ["abc", "3", 2.5, -1, -100, NaN, Infinity, null, undefined, true, { n: 2 }, [2]]) {
    assert.throws(
      () => assertPreferenceHits(record({ hits: bad }) as never),
      /Preference hits is not a non-negative integer/,
    );
  }
  for (const good of [0, 1, 3, 999999]) {
    assert.doesNotThrow(() => assertPreferenceHits(record({ hits: good }) as never));
  }
  assert.throws(
    () => assertPreferenceHits(record({ hits: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("preference-hits-shape: a poisoned count fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    const store = new PreferenceStore(root);
    const clean = store.note("sam", "I like quiet mornings", "like", "proof");
    const poisoned = store.note("sam", "I like strong tea", "like", "proof");
    store.close();
    assert.equal(clean.hits, 1);
    poisonHits(root, poisoned.id, "abc");
    const reopened = new PreferenceStore(root);
    try {
      assert.throws(() => reopened.list(), /Preference hits is not a non-negative integer/);
      assert.throws(() => reopened.get(poisoned.id), /Preference hits is not a non-negative integer/);
    } finally { reopened.close(); }
    // The grade rides the store's validation exemption:
    // a shape failure is not a store failure and ledgers
    // no preference-store-failed line.
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "preference-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preference-hits-shape: a poisoned candidate dies named at promote before any row becomes law", () => {
  const root = scratch();
  try {
    const store = new PreferenceStore(root);
    store.note("sam", "I like quiet mornings", "like", "proof");
    store.note("sam", "I like quiet mornings", "like", "proof");
    const earned = store.note("sam", "I like quiet mornings", "like", "proof");
    const poisoned = store.note("sam", "I like strong tea", "like", "proof");
    store.close();
    assert.equal(earned.hits, 3);
    // Before the grade this row promoted on hits >= 3 in
    // SQL alone: TEXT outranks INTEGER, so "abc" passed.
    poisonHits(root, poisoned.id, "abc");
    const reopened = new PreferenceStore(root);
    try {
      assert.throws(() => reopened.promote(), /Preference hits is not a non-negative integer/);
    } finally { reopened.close(); }
    // The grade runs before any update: neither row moved.
    assert.equal(storedRow(root, poisoned.id).status, "noted");
    assert.equal(storedRow(root, earned.id).status, "noted");
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "preference-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preference-hits-shape: note on a poisoned record dies named and leaves the stored count exactly as stored", () => {
  const root = scratch();
  try {
    const store = new PreferenceStore(root);
    const poisoned = store.note("sam", "I like strong tea", "like", "proof");
    store.close();
    poisonHits(root, poisoned.id, "abc");
    const reopened = new PreferenceStore(root);
    try {
      assert.throws(
        () => reopened.note("sam", "I like strong tea", "like", "proof"),
        /Preference hits is not a non-negative integer/,
      );
    } finally { reopened.close(); }
    // Before the grade this note returned hits "abc1"
    // while the store wrote 1; now nothing is written.
    assert.equal(storedRow(root, poisoned.id).hits, "abc");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preference-hits-shape: a clean registry reads back exactly and promotion still earns law at the bound", () => {
  const root = scratch();
  try {
    const store = new PreferenceStore(root);
    try {
      store.note("sam", "I like quiet mornings", "like", "proof");
      store.note("sam", "I like quiet mornings", "like", "proof");
      const third = store.note("sam", "I like quiet mornings", "like", "proof");
      assert.equal(third.hits, 3);
      const promoted = store.promote() as Preference[];
      assert.equal(promoted.length, 1);
      assert.equal(promoted[0].hits, 3);
      assert.equal(promoted[0].status, "law");
      const laws = store.lawsFor("sam");
      assert.equal(laws.length, 1);
      assert.equal(laws[0].id, third.id);
      assert.equal(store.get(third.id)?.hits, 3);
      assert.equal(store.get("no-such-preference"), undefined);
      assert.equal(store.list("sam").length, 1);
    } finally { store.close(); }
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "preference-store-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
