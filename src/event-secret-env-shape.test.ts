import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./sqlite.js";
import { readActivity } from "./activity.js";
import {
  assertEventBindingSecretEnv, bindEvent, eventBindings, findEventBinding,
  readEventStore, unbindEvent, updateEventBinding, type EventBinding,
} from "./events.js";

// Event binding secretEnv grading (gap found 2026-12-09,
// hourly run 11:04 EST, proven in that run's research): the
// events registry grading series' third and last record
// field, after name and profile. rowToBinding graded name
// and profile, so a stored secretEnv rode the fold ungraded
// while secretEnv IS the binding's key door - eventBindings
// feeds the signed-webhook accept door, and acceptEvent
// looks up env[binding.secretEnv] to verify the HMAC
// signature (a secretEnv that is not a real env NAME
// silently verifies against nothing, or names an unrelated
// variable), the CLI events views, and the accept / unbind
// registry gates. Beside one clean binding, a binding
// stored with secretEnv "lowercase_env", "sam_event", "",
// "-BAD", "A B", "9BAD", a 65-char string, 42, true, {},
// [], null, or 123.5 read back raw through eventBindings
// unnamed, and a binding stored with secretEnv absent read
// back with the field silently missing. The fold now
// grades every parsed record through the writers' only
// stored shape: bindEvent, the only creation writer,
// refuses any secretEnv failing ENV_RE, and
// updateEventBinding validates a patched secretEnv against
// ENV_RE the same way, so a stored secretEnv is a string
// matching ENV_RE. The grade rides the store's validation
// exemption - a shape failure is not a store failure, so
// no event-failed line is ledgered for it. The stored value
// never enters the error: it is a shape fact only, and no
// stored secret name is echoed or ledgered beyond its
// shape verdict.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-event-secret-env-shape-"));
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "lead-arrived", profile: "sam", secretEnv: "SAM_EVENT_TEST_SECRET", ...over };
}

/** Rewrite one stored secretEnv the way a pre-grade record
 *  or a hand edit of events.db leaves it. The row is keyed
 *  by its column name, which the poison leaves untouched. */
function poisonSecretEnv(root: string, bad: unknown, drop = false): void {
  const db = openDatabase(join(root, ".sam", "events.db"));
  try {
    const row = db.prepare("SELECT data FROM event_bindings WHERE name=?").get("lead-arrived") as { data: string };
    const binding = JSON.parse(row.data) as Record<string, unknown>;
    if (drop) delete binding.secretEnv; else binding.secretEnv = bad;
    db.prepare("UPDATE event_bindings SET data=? WHERE name=?").run(JSON.stringify(binding), "lead-arrived");
  } finally { db.close(); }
}

function storedCount(root: string): number {
  const db = openDatabase(join(root, ".sam", "events.db"));
  try { return (db.prepare("SELECT COUNT(*) AS n FROM event_bindings").get() as { n: number }).n; }
  finally { db.close(); }
}

const BAD_SECRET_ENVS: unknown[] = ["lowercase_env", "sam_event", "", "-BAD", "A B", "9BAD", "A".repeat(65), 42, true, {}, [], null, 123.5];

test("event-secret-env-shape: the grade dies named on every secretEnv outside the writer shape, and never carries the stored value", () => {
  for (const bad of [...BAD_SECRET_ENVS, undefined]) {
    assert.throws(
      () => assertEventBindingSecretEnv(record({ secretEnv: bad }) as never),
      /Event binding secretEnv is not a valid event binding secretEnv/,
    );
  }
  assert.doesNotThrow(() => assertEventBindingSecretEnv(record() as never));
  assert.doesNotThrow(() => assertEventBindingSecretEnv(record({ secretEnv: "A" }) as never));
  assert.doesNotThrow(() => assertEventBindingSecretEnv(record({ secretEnv: "A".repeat(64) }) as never));
  assert.doesNotThrow(() => assertEventBindingSecretEnv(record({ secretEnv: "SAM_EVENT_X2" }) as never));
  assert.throws(
    () => assertEventBindingSecretEnv(record({ secretEnv: "not a valid env name" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("not a valid env name"),
  );
});

test("event-secret-env-shape: a poisoned secretEnv fails the registry read named at both read seams, with no store-failure line", () => {
  for (const bad of BAD_SECRET_ENVS) {
    const root = scratch();
    try {
      bindEvent(root, record() as never);
      poisonSecretEnv(root, bad);
      assert.throws(() => eventBindings(root), /Event binding secretEnv is not a valid event binding secretEnv/);
      assert.throws(() => readEventStore(root), /Event binding secretEnv is not a valid event binding secretEnv/);
      assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("event-secret-env-shape: an absent secretEnv fails the registry read named, with no store-failure line", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonSecretEnv(root, undefined, true);
    assert.throws(() => eventBindings(root), /Event binding secretEnv is not a valid event binding secretEnv/);
    assert.throws(() => readEventStore(root), /Event binding secretEnv is not a valid event binding secretEnv/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-secret-env-shape: a poisoned secretEnv stops the single-binding read named instead of resolving a phantom key door", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonSecretEnv(root, "lowercase_env");
    assert.throws(() => findEventBinding(root, "lead-arrived"), /Event binding secretEnv is not a valid event binding secretEnv/);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-secret-env-shape: a poisoned secretEnv stops the bind and update doors named and changes nothing", () => {
  const root = scratch();
  try {
    bindEvent(root, record() as never);
    poisonSecretEnv(root, 42);
    const before = storedCount(root);
    assert.throws(
      () => bindEvent(root, { name: "lead-arrived", profile: "sam", secretEnv: "SAM_EVENT_TEST_SECRET" }),
      /Event binding secretEnv is not a valid event binding secretEnv/,
    );
    assert.throws(
      () => updateEventBinding(root, "lead-arrived", { profile: "ops" }),
      /Event binding secretEnv is not a valid event binding secretEnv/,
    );
    assert.equal(storedCount(root), before);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("event-secret-env-shape: a clean registry reads back exactly and the bind / update / unbind round trip is untouched", () => {
  const root = scratch();
  try {
    const bound = bindEvent(root, record() as never);
    assert.equal(bound.secretEnv, "SAM_EVENT_TEST_SECRET");
    bindEvent(root, { name: "deploy-done", profile: "trading", secretEnv: "SAM_EVENT_DEPLOY_SECRET" });
    assert.deepEqual(eventBindings(root).map(b => b.secretEnv), ["SAM_EVENT_TEST_SECRET", "SAM_EVENT_DEPLOY_SECRET"]);
    assert.deepEqual(readEventStore(root).bindings.map(b => b.secretEnv), ["SAM_EVENT_TEST_SECRET", "SAM_EVENT_DEPLOY_SECRET"]);
    assert.equal(findEventBinding(root, "lead-arrived").secretEnv, "SAM_EVENT_TEST_SECRET");
    const updated = updateEventBinding(root, "lead-arrived", { secretEnv: "SAM_EVENT_OTHER_SECRET" });
    assert.equal(updated?.secretEnv, "SAM_EVENT_OTHER_SECRET");
    assert.equal(unbindEvent(root, "lead-arrived"), true);
    assert.deepEqual(eventBindings(root).map(b => b.name), ["deploy-done"]);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "event-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
