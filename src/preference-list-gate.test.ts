import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { PreferenceStore, findPreferencesForList, preferenceListBlocker, preferenceProfileBlocker } from "./preferences.js";

// The read gate for the preferences list door: the
// add door on this registry reads it through
// preferenceProfileBlocker, the ONE source, and the
// revoke door resolves its id through findPreference,
// but `sam preferences list --profile <name>` rode
// PreferenceStore.list with a raw name, so an unknown
// or folded profile read as a silent empty list with
// exit 0 - byte-identical to a registered profile
// that genuinely holds no preferences. A folded typo
// ("DIP" for "dip") therefore read as that profile
// carrying no standing law at all while the real
// profile's law was never what was read. The door
// now resolves a GIVEN --profile FIRST through
// preferenceListBlocker / findPreferencesForList,
// this door's names over preferenceProfileBlocker;
// no --profile still lists every profile.
// PreferenceStore.list keeps its permissive contract
// for internal callers (lawsFor and the dashboard
// status name their profile by construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-preference-list-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function plant(root: string, profile: string, statement: string): void {
  const store = new PreferenceStore(root);
  try { store.note(profile, statement, "rule", "operator"); } finally { store.close(); }
}

test("preference list gate: sam and a registered profile read no blocker, and no profile lists every profile's records", () => {
  const root = fresh();
  try {
    plant(root, "sam", "Always answer plainly");
    register(root, "second-shift");
    plant(root, "second-shift", "Never email clients after 9pm");
    assert.equal(preferenceListBlocker(root, "sam"), null);
    assert.equal(preferenceListBlocker(root, "second-shift"), null);
    assert.equal(findPreferencesForList(root, "sam").length, 1);
    assert.equal(findPreferencesForList(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preference list gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = preferenceListBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in preference detail. Valid profiles: sam, second-shift");
    assert.equal(blocker, preferenceProfileBlocker(root, "nosuchprofile"));
    assert.throws(() => findPreferencesForList(root, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preference list gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = preferenceListBlocker(root, "Second Shift");
    assert.equal(blocker, "Unknown profile \"Second Shift\" in preference detail. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.throws(() => findPreferencesForList(root, "Second Shift"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preference list gate: a profile's records read back through the resolved door, scoped to that profile alone", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    plant(root, "sam", "Always answer plainly");
    plant(root, "second-shift", "Never email clients after 9pm");
    const rows = findPreferencesForList(root, "second-shift");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].profile, "second-shift");
    assert.equal(rows[0].statement, "Never email clients after 9pm");
    assert.equal(rows[0].status, "law");
    assert.deepEqual(findPreferencesForList(root, "sam").map(r => r.statement), ["Always answer plainly"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preference list gate: a refused read creates no store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findPreferencesForList(root, "Second Shift"));
    assert.equal(existsSync(join(root, ".sam", "preferences.db")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("preference list gate: PreferenceStore.list keeps its permissive contract for internal callers", () => {
  const root = fresh();
  try {
    const store = new PreferenceStore(root);
    try {
      store.note("trading", "Keep answers short", "rule", "operator");
      assert.equal(store.list("trading").length, 1);
      assert.deepEqual(store.list("nosuchprofile"), []);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
