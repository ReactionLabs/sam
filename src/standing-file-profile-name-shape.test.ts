import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import {
  listStandingFiles, normalizeStandingProfileName, standingFileProfileBlocker,
  standingSummary, writeStandingFile,
} from "./standing-files.js";
import { openDatabase } from "./sqlite.js";

// Standing-file profile name shape grading (gap found 2026-12-04,
// hourly run 23:04 EST, proven in this run's research):
// standingFileProfileBlocker folds stored profile names through
// normalizeStandingProfileName, and that fold threw raw
// "name.toLowerCase is not a function" on a stored name carried
// as a non-string, so ANY call - a folded good name, an unknown
// name, a numeric caller - died raw and the standing-files
// profile door was wedged for every profile while the corrupt
// row sat anywhere in the store. The wedge reached the write
// door (a folded name could not write) and standingSummary
// (the read behind the dashboard status / CLI overview), which
// iterates every stored profile through the same gate. The
// gate now grades the name it folds:
// normalizeStandingProfileName dies named on a non-string
// caller value, the fold filter skips non-string stored names
// (one can never fold-match a string target), the refusal
// listing renders a misshapen stored name through
// heartbeatProfileFailureName - "(profile name is not a
// string)" - and standingSummary skips a non-string stored
// profile instead of dying on it, so the door keeps working
// for every well-formed profile. PROVEN SHAPE: the number shape
// is NOT reachable in this table - agent_profiles.name is a
// TEXT-affinity column, so SET name = 42 stores the string
// "42" and the gate reads it fine. The reachable misshapen
// shape is a blob (CAST AS BLOB, the one non-string value a
// TEXT column can hold, the shape a hand edit or migration
// leaves), so the tests corrupt through that shape. A
// blob-named profile is not nameable by exact name (a blob
// never equals a string).

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-standing-file-profile-name-shape-"));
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
  register(root, "good-one");
  rewriteAgentName(root, "second-shift", "CAST('42' AS BLOB)");
  return root;
}

test("standing-file-profile-name-shape: a folded good name still corrects with a misshapen row in the store", () => {
  const root = freshCorrupt();
  try {
    assert.equal(
      standingFileProfileBlocker(root, "Good One"),
      "Unknown profile \"Good One\" in standing file detail. Valid profiles: sam, good-one, (profile name is not a string). Did you mean \"good-one\"?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("standing-file-profile-name-shape: an unknown profile refuses naming the registry with the misshapen row listed shape-only", () => {
  const root = freshCorrupt();
  try {
    assert.equal(
      standingFileProfileBlocker(root, "nosuchprofile"),
      "Unknown profile \"nosuchprofile\" in standing file detail. Valid profiles: sam, good-one, (profile name is not a string)",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("standing-file-profile-name-shape: a blob whose bytes would fold-match is skipped, never coerced into a correction", () => {
  const root = scratch();
  try {
    register(root, "second-shift");
    register(root, "good-one");
    rewriteAgentName(root, "good-one", "CAST('good-one' AS BLOB)");
    // "Good One" folds to "good-one", which the blob's bytes
    // would match if the fold coerced - the blob row is skipped,
    // so no correction, and the good profile still corrects on
    // its own folded name.
    assert.equal(
      standingFileProfileBlocker(root, "Good One"),
      "Unknown profile \"Good One\" in standing file detail. Valid profiles: sam, second-shift, (profile name is not a string)",
    );
    assert.equal(
      standingFileProfileBlocker(root, "Second Shift"),
      "Unknown profile \"Second Shift\" in standing file detail. Valid profiles: sam, second-shift, (profile name is not a string). Did you mean \"second-shift\"?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("standing-file-profile-name-shape: exact good names and sam are unmoved and the corrupt row is not nameable by exact name", () => {
  const root = freshCorrupt();
  try {
    assert.equal(standingFileProfileBlocker(root, "good-one"), null);
    assert.equal(standingFileProfileBlocker(root, "sam"), null);
    // The blob row's bytes are "42", but a blob never equals the
    // string "42": the row stays unnameable and refuses.
    assert.equal(
      standingFileProfileBlocker(root, "42"),
      "Unknown profile \"42\" in standing file detail. Valid profiles: sam, good-one, (profile name is not a string)",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("standing-file-profile-name-shape: normalizeStandingProfileName dies named on a non-string value", () => {
  for (const bad of [42, null, undefined, {}, ["x"]]) {
    assert.throws(
      () => normalizeStandingProfileName(bad as unknown as string),
      /Standing file profile name is not a string/,
    );
  }
  assert.equal(normalizeStandingProfileName("Second Shift"), "second-shift");
  assert.equal(normalizeStandingProfileName("Dip_Telegram"), "dip-telegram");
  assert.equal(normalizeStandingProfileName(""), "");
});

test("standing-file-profile-name-shape: a numeric or null caller dies named instead of folding to empty", () => {
  const root = freshCorrupt();
  try {
    assert.throws(
      () => standingFileProfileBlocker(root, 42 as unknown as string),
      /Standing file profile name is not a string/,
    );
    assert.throws(
      () => standingFileProfileBlocker(root, null as unknown as string),
      /Standing file profile name is not a string/,
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("standing-file-profile-name-shape: write and list refuse in the ONE source's words with a misshapen row in the store, and write nothing", () => {
  const root = freshCorrupt();
  try {
    assert.throws(
      () => writeStandingFile(root, "Good One", "persona", "x"),
      (e: unknown) => e instanceof Error && e.message === "Unknown profile \"Good One\" in standing file detail. Valid profiles: sam, good-one, (profile name is not a string). Did you mean \"good-one\"?",
    );
    // "Second Shift" folds to the blob row's bytes, which are
    // skipped, so it folds to nothing and keeps the standing
    // "Invalid profile name" refusal - the corrupt row offers
    // no correction for its own old name.
    assert.throws(
      () => writeStandingFile(root, "Second Shift", "persona", "x"),
      (e: unknown) => e instanceof Error && e.message === "Invalid profile name: Second Shift",
    );
    assert.deepEqual(standingSummary(root), []);
    assert.deepEqual(listStandingFiles(root, "good-one").map(e => e.present), [false, false, false]);
    assert.throws(
      () => listStandingFiles(root, "Good One"),
      /Unknown profile "Good One" in standing file detail\. Valid profiles: sam, good-one, \(profile name is not a string\)\. Did you mean "good-one"\?/,
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("standing-file-profile-name-shape: standingSummary skips the misshapen row and still lists the well-formed profiles' files", () => {
  const root = scratch();
  try {
    register(root, "second-shift");
    register(root, "good-one");
    writeStandingFile(root, "good-one", "persona", "a good persona");
    rewriteAgentName(root, "second-shift", "CAST('42' AS BLOB)");
    const summary = standingSummary(root);
    assert.equal(summary.length, 1);
    assert.equal(summary[0]!.profile, "good-one");
    assert.deepEqual(summary[0]!.files, ["persona"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
