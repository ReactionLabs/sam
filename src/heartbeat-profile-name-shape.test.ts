import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import {
  heartbeatProfileBlocker, normalizeHeartbeatProfileName,
} from "./heartbeat.js";
import { openDatabase } from "./sqlite.js";

// Heartbeat-profile name shape grading (gap found 2026-12-04,
// hourly run 21:04 EST, proven in this run's research):
// heartbeatProfileBlocker folds stored profile names through
// normalizeHeartbeatProfileName, and that fold threw raw
// "name.toLowerCase is not a function" on a stored name carried
// as a non-string, so ANY refusal - an unknown profile, a
// folded good name, a numeric-looking name - died raw and no
// heartbeat job could be created or proposed naming a profile
// by folded name while the corrupt row sat anywhere in the
// store (exact-name paths never touched the fold and kept
// working). The gate now grades the name it folds:
// normalizeHeartbeatProfileName dies named on a non-string
// caller value, the fold filter skips non-string stored names
// (one can never fold-match a string target), and the registry
// listing renders a misshapen stored name through
// heartbeatProfileFailureName - "(profile name is not a
// string)" - so the door keeps working for every well-formed
// profile. PROVEN SHAPE: the number shape is NOT reachable in
// this table - agent_profiles.name is a TEXT-affinity column,
// so SET name = 42 stores the string "42" and the gate reads
// it fine. The reachable misshapen shape is a blob (CAST AS
// BLOB, the one non-string value a TEXT column can hold, the
// shape a hand edit or migration leaves), so the tests corrupt
// through that shape. A blob-named profile is not nameable by
// exact name (a blob never equals a string), unlike the
// channel case, where the corrupt row keeps its id.

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-hb-profile-name-shape-"));
}

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

/** Rewrite one stored agent's name through raw SQL, the shape a
 *  hand edit / migration / corrupt row leaves. */
function rewriteAgentName(root: string, name: string, sql: string): void {
  const db = openDatabase(join(root, ".sam", "chats.db"));
  try {
    db.prepare("UPDATE agent_profiles SET name = " + sql + " WHERE name = ?").run(name);
  } finally { db.close(); }
}

function freshCorrupt(): string {
  const root = scratch();
  register(root, "second-shift");
  register(root, "trading");
  rewriteAgentName(root, "trading", "CAST('42' AS BLOB)");
  return root;
}

test("heartbeat-profile-name-shape: an unknown profile refuses naming the registry with the misshapen row listed shape-only", () => {
  const root = freshCorrupt();
  try {
    const blocker = heartbeatProfileBlocker(root, "nosuchprofile")!;
    assert.equal(
      blocker,
      "Unknown profile \"nosuchprofile\" in heartbeat detail. Valid profiles: sam, second-shift, (profile name is not a string)",
    );
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.throws(() => { const b = heartbeatProfileBlocker(root, "nosuchprofile"); if (b) throw Error(b); }, (e: unknown) => e instanceof Error && e.message === blocker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-profile-name-shape: a folded good name still corrects with a misshapen row in the store", () => {
  const root = freshCorrupt();
  try {
    const blocker = heartbeatProfileBlocker(root, "Second Shift")!;
    assert.equal(
      blocker,
      "Unknown profile \"Second Shift\" in heartbeat detail. Valid profiles: sam, second-shift, (profile name is not a string). Did you mean \"second-shift\"?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-profile-name-shape: a numeric-looking name never fold-matches the misshapen row", () => {
  const root = freshCorrupt();
  try {
    const blocker = heartbeatProfileBlocker(root, "42")!;
    assert.match(blocker, /^Unknown profile "42" in heartbeat detail\. Valid profiles: /);
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.match(blocker, /\(profile name is not a string\)/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-profile-name-shape: an exact good name and sam read no blocker and the corrupt row is not nameable by exact name", () => {
  const root = freshCorrupt();
  try {
    assert.equal(heartbeatProfileBlocker(root, "second-shift"), null);
    assert.equal(heartbeatProfileBlocker(root, "sam"), null);
    // The blob row's bytes are "42", but a blob never equals the
    // string "42": the row stays unnameable and lists shape-only.
    const blocker = heartbeatProfileBlocker(root, "42")!;
    assert.match(blocker, /\(profile name is not a string\)/);
    assert.doesNotMatch(blocker, /Did you mean/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-profile-name-shape: normalizeHeartbeatProfileName dies named on a non-string value", () => {
  for (const bad of [42, null, undefined, {}, ["x"]]) {
    assert.throws(
      () => normalizeHeartbeatProfileName(bad as unknown as string),
      /Heartbeat profile name is not a string/,
    );
  }
  assert.equal(normalizeHeartbeatProfileName("Second Shift"), "second-shift");
  assert.equal(normalizeHeartbeatProfileName("Dip_Telegram"), "dip-telegram");
  assert.equal(normalizeHeartbeatProfileName(""), "");
});

test("heartbeat-profile-name-shape: a blob whose bytes would fold-match is skipped, never coerced into a correction", () => {
  const root = scratch();
  try {
    register(root, "second-shift");
    register(root, "trading");
    rewriteAgentName(root, "trading", "CAST('trading' AS BLOB)");
    // "Trading" folds to "trading", which the blob's bytes would
    // match if the fold coerced - the blob row is skipped, so no
    // correction, and the good profile still corrects on its own
    // folded name.
    const blocker = heartbeatProfileBlocker(root, "Trading")!;
    assert.match(blocker, /\(profile name is not a string\)/);
    assert.doesNotMatch(blocker, /Did you mean/);
    assert.match(heartbeatProfileBlocker(root, "Second Shift")!, /Did you mean "second-shift"/);
    assert.equal(heartbeatProfileBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heartbeat-profile-name-shape: an empty registry reads sam only and a registry with only the corrupt row lists shape-only", () => {
  const root = scratch();
  try {
    assert.equal(
      heartbeatProfileBlocker(root, "nosuchprofile"),
      "Unknown profile \"nosuchprofile\" in heartbeat detail. Valid profiles: sam",
    );
    register(root, "trading");
    rewriteAgentName(root, "trading", "CAST('42' AS BLOB)");
    assert.equal(
      heartbeatProfileBlocker(root, "nosuchprofile"),
      "Unknown profile \"nosuchprofile\" in heartbeat detail. Valid profiles: sam, (profile name is not a string)",
    );
    assert.equal(heartbeatProfileBlocker(root, "sam"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
