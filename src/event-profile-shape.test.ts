import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertEventBindingProfile, bindEvent, eventBindings, findEventBinding,
  readEventStore, unbindEvent, updateEventBinding, type EventBinding,
} from "./events.js";

// Event binding profile grading (gap found 2026-12-09,
// hourly run 10:04 EST, proven in that run's research): the
// events registry grading series' second field, after name.
// rowToBinding graded only the name, so a stored profile
// rode the fold ungraded while profile IS the binding's
// target - eventBindings feeds the signed-webhook accept
// door, and acceptEvent wakes binding.profile (a profile
// that no longer names a real agent wakes a phantom or
// nothing), the CLI events views, and the accept / unbind
// registry gates. Beside one clean binding, a binding
// stored with profile "SAM", "Lead Profile", "", "-bad",
// "a b", "9bad", a 65-char string, 42, true, {}, [], null,
// 123.5, or absent read back raw through eventBindings
// unnamed. The fold now grades every parsed record through
// the writers' only stored shape: bindEvent, the only
// creation writer, refuses any profile failing NAME_RE,
// and updateEventBinding validates a patched profile
// against NAME_RE the same way, so a stored profile is a
// string matching NAME_RE. The grade rides the store's
// validation exemption - a shape failure is not a store
// failure, so no event-failed line is ledgered for it. The
// stored value never enters the error: it is a shape fact
// only.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-event-profile-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "lead-arrived", profile: "sam", secretEnv: "SAM_EVENT_TEST_SECRET", ...over };
}

/** Rewrite one stored profile the way a pre-grade record or
 *  a hand edit of events.db leaves it. The row is keyed by
 *  its column name, which the poison leaves untouched. */
function poisonProfile(root: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "events.db"));
  try {
    const row = db.prepare("SELECT data FROM event_bindings WHERE name=?").get("lead-arrived") as { data: string };
    const binding = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete binding.profile; else binding.profile = bad;
    db.prepare("UPDATE event_bindings SET data=? WHERE name=?").run(JSON.stringify(binding), "lead-arrived");
  } finally { db.close(); }
}

function storedCount(root: string): number {
  const db = openDatabase(join(root, ".sam", "events.db"));
  try { return (db.prepare("SELECT COUNT(*) AS n FROM event_bindings").get() as { n: number }).n; }
  finally { db.close(); }
}

const BAD_PROFILES: unknown[] = ["SAM", "Lead Profile", "", "-bad", "a b", "9bad", "a".repeat(65), 42, true, {}, [], null, 123.5];

test("event-profile-shape: the grade dies named on every profile outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_PROFILES, undefined]) {
    assert.throws(
      () => assertEventBindingProfile(record({ profile: bad }) as never),
      /Event binding profile is not a valid event binding profile/,
    );
  }
  assert.doesNotThrow(() => assertEventBindingProfile(record() as never));
  assert.doesNotThrow(() => assertEventBindingProfile(record({ profile: "a" }) as never));
  assert.doesNotThrow(() => assertEventBindingProfile(record({ profile: "a".repeat(64) }) as never));
  assert.doesNotThrow(() => assertEventBindingProfile(record({ profile: "deploy.done_2-now" }) as never));
  assert.throws(
    () => assertEventBindingProfile(record({ profile: "Secret Profile Name" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("Secret Profile Name"),
  );
});

test("event-profile-shape: a poisoned profile fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_PROFILES) {
    const root = scratch();
    try {
      bindEvent(root, record() as never);
      poisonProfile(root, bad);
      assert.throws(() => eventBindings(root), /Event binding profile is not a valid event binding profile/);
      assert.throws(() => readEventStore(root), /Event binding profile is not a valid event binding profile/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("event-profile-shape: an absent profile fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonProfile(root, undefined, true);
    assert.throws(() => eventBindings(root), /Event binding profile is not a valid event binding profile/);
    assert.throws(() => readEventStore(root), /Event binding profile is not a valid event binding profile/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-profile-shape: a poisoned profile stops the single-binding read named instead of resolving a phantom target", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonProfile(root, "Lead Profile");
    assert.throws(() => findEventBinding(root, "lead-arrived"), /Event binding profile is not a valid event binding profile/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-profile-shape: a poisoned profile stops the bind and update doors named and changes nothing", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonProfile(root, 42);
    const before = storedCount(root);
    assert.throws(
      () => bindEvent(root, { name: "lead-arrived", profile: "sam", secretEnv: "SAM_EVENT_TEST_SECRET" }),
      /Event binding profile is not a valid event binding profile/,
    );
    assert.throws(
      () => updateEventBinding(root, "lead-arrived", { secretEnv: "SAM_EVENT_OTHER_SECRET" }),
      /Event binding profile is not a valid event binding profile/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-profile-shape: a clean registry reads back exactly and the bind / update / unbind round trip is untouched", () => {
  const root = scratch();
  try {
    const bound = bindEvent(root, record() as never);
    assert.equal(bound.profile, "sam");
    bindEvent(root, { name: "deploy-done", profile: "trading", secretEnv: "SAM_EVENT_DEPLOY_SECRET" });
    assert.deepEqual(eventBindings(root).map(b => b.profile), ["sam", "trading"]);
    assert.deepEqual(readEventStore(root).bindings.map(b => b.profile), ["sam", "trading"]);
    assert.equal(findEventBinding(root, "lead-arrived").profile, "sam");
    const updated = updateEventBinding(root, "lead-arrived", { profile: "ops" });
    assert.equal(updated?.profile, "ops");
    assert.equal(unbindEvent(root, "lead-arrived"), true);
    assert.deepEqual(eventBindings(root).map(b => b.name), ["deploy-done"]);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
