import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertEventBindingName, bindEvent, eventBindings, findEventBinding,
  readEventStore, unbindEvent, type EventBinding,
} from "./events.js";

// Event binding name grading (gap found 2026-12-09, hourly
// run 09:04 EST, proven in that run's research): the opening
// field of the events registry grading series.
// rowToBinding folded each stored row through
// legacyBinding, which checks only that name, profile, and
// secretEnv are strings, so a stored name rode the fold
// ungraded while name IS the binding's address -
// eventBindings feeds the signed-webhook accept door, the
// CLI events views, and the accept / unbind registry gates.
// Beside one clean binding, a binding stored with name
// "SAM", "Lead Arrived", "", "-bad", "a b", "9bad", or a
// 65-char string read back raw through eventBindings
// unnamed, and one stored with name 42, true, {}, [], null,
// or absent was silently dropped from the read. The fold
// now grades every parsed record through the writers' only
// stored shape: bindEvent, the only creation writer,
// refuses any name failing NAME_RE, and updateEventBinding
// never changes the name, so a stored name is a string
// matching NAME_RE. The grade rides the store's validation
// exemption - a shape failure is not a store failure, so
// no event-failed line is ledgered for it. The stored
// value never enters the error: it is a shape fact only.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-event-name-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "lead-arrived", profile: "sam", secretEnv: "SAM_EVENT_TEST_SECRET", ...over };
}

/** Rewrite one stored name the way a pre-grade record or a
 *  hand edit of events.db leaves it. The row is keyed by its
 *  column name, which the poison leaves untouched. */
function poisonName(root: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "events.db"));
  try {
    const row = db.prepare("SELECT data FROM event_bindings WHERE name=?").get("lead-arrived") as { data: string };
    const binding = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete binding.name; else binding.name = bad;
    db.prepare("UPDATE event_bindings SET data=? WHERE name=?").run(JSON.stringify(binding), "lead-arrived");
  } finally { db.close(); }
}

function storedCount(root: string): number {
  const db = openDatabase(join(root, ".sam", "events.db"));
  try { return (db.prepare("SELECT COUNT(*) AS n FROM event_bindings").get() as { n: number }).n; }
  finally { db.close(); }
}

const BAD_NAMES: unknown[] = ["SAM", "Lead Arrived", "", "-bad", "a b", "9bad", "a".repeat(65), 42, true, {}, [], null, 123.5];

test("event-name-shape: the grade dies named on every name outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_NAMES, undefined]) {
    assert.throws(
      () => assertEventBindingName(record({ name: bad }) as never),
      /Event binding name is not a valid event binding name/,
    );
  }
  assert.doesNotThrow(() => assertEventBindingName(record() as never));
  assert.doesNotThrow(() => assertEventBindingName(record({ name: "a" }) as never));
  assert.doesNotThrow(() => assertEventBindingName(record({ name: "a".repeat(64) }) as never));
  assert.doesNotThrow(() => assertEventBindingName(record({ name: "deploy.done_2-now" }) as never));
  assert.throws(
    () => assertEventBindingName(record({ name: "Secret Door Name" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("Secret Door Name"),
  );
});

test("event-name-shape: a poisoned name fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_NAMES) {
    const root = scratch();
    try {
      bindEvent(root, record() as never);
      poisonName(root, bad);
      assert.throws(() => eventBindings(root), /Event binding name is not a valid event binding name/);
      assert.throws(() => readEventStore(root), /Event binding name is not a valid event binding name/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("event-name-shape: an absent name fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonName(root, undefined, true);
    assert.throws(() => eventBindings(root), /Event binding name is not a valid event binding name/);
    assert.throws(() => readEventStore(root), /Event binding name is not a valid event binding name/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-name-shape: a poisoned name stops the single-binding read named instead of resolving a phantom door", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonName(root, "Lead Arrived");
    assert.throws(() => findEventBinding(root, "lead-arrived"), /Event binding name is not a valid event binding name/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-name-shape: a poisoned name stops the bind door named and inserts nothing", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonName(root, 42);
    const before = storedCount(root);
    assert.throws(
      () => bindEvent(root, { name: "lead-arrived", profile: "sam", secretEnv: "SAM_EVENT_TEST_SECRET" }),
      /Event binding name is not a valid event binding name/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-name-shape: a clean registry reads back exactly and the bind / unbind round trip is untouched", () => {
  const root = scratch();
  try {
    const bound = bindEvent(root, record() as never);
    assert.equal(bound.name, "lead-arrived");
    bindEvent(root, { name: "deploy-done", profile: "sam", secretEnv: "SAM_EVENT_DEPLOY_SECRET" });
    assert.deepEqual(eventBindings(root).map(b => b.name), ["lead-arrived", "deploy-done"]);
    assert.deepEqual(readEventStore(root).bindings.map(b => b.name), ["lead-arrived", "deploy-done"]);
    assert.equal(findEventBinding(root, "lead-arrived").profile, "sam");
    assert.equal(unbindEvent(root, "lead-arrived"), true);
    assert.deepEqual(eventBindings(root).map(b => b.name), ["deploy-done"]);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
