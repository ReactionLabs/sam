import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileSync, mkdirSync } from "node:fs";
import { ChatStore } from "./chats.js";
import {
  correctedProfileName, normalizeProfileName, decideAction, listActions,
} from "./actions.js";
import { openDatabase } from "./sqlite.js";

// Actions-profile name shape grading (gap found 2026-12-04,
// hourly run 22:04 EST, proven in this run's research):
// correctedProfileName folds stored profile names through
// normalizeProfileName, and that fold threw raw
// "name.toLowerCase is not a function" on a stored name carried
// as a non-string, so ANY call - a folded good name, an unknown
// name, a numeric caller - died raw and the correction helper
// was wedged for every profile in the registry while the corrupt
// row sat anywhere in the store. The wedge reached the
// decideAction door: the corrected re-proposal block calls the
// helper inside a try whose catch swallows any throw, so a
// failed heartbeat card whose profile folds to nothing got a
// bare "Invalid profile" result - no "Valid profiles" suffix,
// no re-proposal. The helper now grades the name it folds:
// normalizeProfileName dies named on a non-string caller value,
// the fold filter skips non-string stored names (one can never
// fold-match a string target), and the decideAction fallback
// listing renders a misshapen stored name through
// heartbeatProfileFailureName - "(profile name is not a
// string)" - so the door keeps working for every well-formed
// profile. PROVEN SHAPE: the number shape is NOT reachable in
// this table - agent_profiles.name is a TEXT-affinity column,
// so SET name = 42 stores the string "42" and the helper reads
// it fine. The reachable misshapen shape is a blob (CAST AS
// BLOB, the one non-string value a TEXT column can hold, the
// shape a hand edit or migration leaves), so the tests corrupt
// through that shape. A blob-named profile is not nameable by
// exact name (a blob never equals a string).

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-actions-profile-name-shape-"));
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

test("actions-profile-name-shape: an unknown profile returns null, not a raw throw, with a misshapen row in the store", () => {
  const root = freshCorrupt();
  try {
    assert.equal(correctedProfileName(root, "nosuchprofile"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions-profile-name-shape: a folded good name still corrects with a misshapen row in the store", () => {
  const root = freshCorrupt();
  try {
    assert.equal(correctedProfileName(root, "Second Shift"), "second-shift");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions-profile-name-shape: a blob whose bytes would fold-match is skipped, never coerced into a correction", () => {
  const root = scratch();
  try {
    register(root, "second-shift");
    register(root, "trading");
    rewriteAgentName(root, "trading", "CAST('trading' AS BLOB)");
    // "Trading" folds to "trading", which the blob's bytes would
    // match if the fold coerced - the blob row is skipped, so no
    // correction, and the good profile still corrects on its own
    // folded name.
    assert.equal(correctedProfileName(root, "Trading"), null);
    assert.equal(correctedProfileName(root, "Second Shift"), "second-shift");
    assert.equal(correctedProfileName(root, "second-shift"), "second-shift");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions-profile-name-shape: a numeric-looking name never fold-matches the misshapen row", () => {
  const root = freshCorrupt();
  try {
    assert.equal(correctedProfileName(root, "42"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions-profile-name-shape: exact good names and sam are unmoved and the corrupt row is not nameable by exact name", () => {
  const root = freshCorrupt();
  try {
    assert.equal(correctedProfileName(root, "second-shift"), "second-shift");
    assert.equal(correctedProfileName(root, "sam"), "sam");
    // The blob row's bytes are "42", but a blob never equals the
    // string "42": the row stays unnameable and returns null.
    assert.equal(correctedProfileName(root, "42"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("actions-profile-name-shape: normalizeProfileName dies named on a non-string value", () => {
  for (const bad of [42, null, undefined, {}, ["x"]]) {
    assert.throws(
      () => normalizeProfileName(bad as unknown as string),
      /Profile name is not a string/,
    );
  }
  assert.equal(normalizeProfileName("Second Shift"), "second-shift");
  assert.equal(normalizeProfileName("Dip_Telegram"), "dip-telegram");
  assert.equal(normalizeProfileName(""), "");
});

test("actions-profile-name-shape: a failed legacy card names the valid profiles with the misshapen row listed shape-only, and creates no re-proposal", async () => {
  const root = freshCorrupt();
  try {
    // A proposal written before proposal-time validation existed,
    // seeded straight into the store the way Dip's PC record sits
    // today. Its profile fails the execution regex and folds to
    // nothing, so no correction exists - the failure result must
    // carry the registry, with the corrupt row listed shape-only.
    mkdirSync(join(root, ".sam"), { recursive: true });
    const legacy = { id: "1d255a8d-6d00-47c6-b00e-5f2e089ab0d6", actor: "sam", kind: "heartbeat", title: "Ghost check", detail: JSON.stringify({ name: "ghost check", minutes: 1440, profile: "Ghost Profile", prompt: "Check ghosts" }), status: "pending", createdAt: new Date().toISOString(), decidedAt: null, result: null, chatId: null };
    writeFileSync(join(root, ".sam", "actions.json"), JSON.stringify([legacy], null, 2));
    const failed = await decideAction(root, legacy.id, true);
    assert.equal(failed.status, "failed");
    assert.equal(
      failed.result,
      "Invalid profile. Valid profiles: sam, second-shift, (profile name is not a string)",
    );
    assert.equal(listActions(root).filter(x => x.status === "pending").length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
