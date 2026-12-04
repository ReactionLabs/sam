import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBrief, senseItemLines } from "./brief.js";
import { readActivity } from "./activity.js";
import type { SenseRunner } from "./senses.js";

// Brief sense-item fields die named instead of folding as an
// empty morning (hourly run 2026-12-04 12:04 EST): a present,
// non-null title / time / sender that is not a string, a
// non-object item, and a non-array `items` envelope all died
// silently before - the section read "empty" for a day the
// sense actually answered.

const NOW = new Date("2026-11-10T13:00:00.000Z"); // 08:00 EST
const NAMED = "Sense returned an invalid response";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "sam-brief-sense-"));
  const root = join(base, "home");
  const binDir = join(base, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const gog = join(binDir, "gog");
  writeFileSync(gog, "#!/bin/sh\nexit 0\n");
  chmodSync(gog, 0o755);
  return { base, root, env: { SAM_GOG_BIN: gog, PATH: binDir } as NodeJS.ProcessEnv };
}

function runnerFor(agenda: string, mail: string): SenseRunner {
  return async (_file, args) => {
    if (args[0] === "calendar") return { exitCode: 0, output: agenda };
    if (args[0] === "gmail") return { exitCode: 0, output: mail };
    return { exitCode: 1, output: "" };
  };
}

test("brief sense fields: a numeric title dies named, never as no items", () => {
  assert.throws(() => senseItemLines(JSON.stringify([{ summary: 42 }])), (e: unknown) => e instanceof Error && e.message === NAMED);
});

test("brief sense fields: an object title dies named, never as no items", () => {
  assert.throws(() => senseItemLines(JSON.stringify([{ summary: { text: "Dentist" } }])), (e: unknown) => e instanceof Error && e.message === NAMED);
});

test("brief sense fields: a non-object item dies named, never as no items", () => {
  assert.throws(() => senseItemLines(JSON.stringify([42])), (e: unknown) => e instanceof Error && e.message === NAMED);
  assert.throws(() => senseItemLines(JSON.stringify([true])), (e: unknown) => e instanceof Error && e.message === NAMED);
  assert.throws(() => senseItemLines(JSON.stringify([["Dentist"]])), (e: unknown) => e instanceof Error && e.message === NAMED);
});

test("brief sense fields: an object sender dies named, never as a title with no sender", () => {
  assert.throws(() => senseItemLines(JSON.stringify([{ summary: "Dentist", from: { name: "John" } }])), (e: unknown) => e instanceof Error && e.message === NAMED);
});

test("brief sense fields: a numeric nested dateTime dies named, never as a title with no time", () => {
  assert.throws(() => senseItemLines(JSON.stringify([{ summary: "Dentist", start: { dateTime: 42 } }])), (e: unknown) => e instanceof Error && e.message === NAMED);
});

test("brief sense fields: a title object carrying a dateTime dies named - the nested descent is for times only", () => {
  assert.throws(() => senseItemLines(JSON.stringify([{ summary: { dateTime: "2026-11-10T14:00:00Z" } }])), (e: unknown) => e instanceof Error && e.message === NAMED);
});

test("brief sense fields: a non-array items envelope dies named, never as raw JSON text lines", () => {
  assert.throws(() => senseItemLines(JSON.stringify({ items: "x" })), (e: unknown) => e instanceof Error && e.message === NAMED);
});

test("brief sense fields: the named error carries no payload bytes", () => {
  assert.throws(
    () => senseItemLines(JSON.stringify([{ summary: { text: "MARKER-9f3a7-secret" } }])),
    (e: unknown) => e instanceof Error && e.message === NAMED && !e.message.includes("MARKER-9f3a7"),
  );
});

test("brief sense fields: legitimate shapes read exactly as before", () => {
  assert.deepEqual(
    senseItemLines(JSON.stringify([{ summary: "Dentist", start: { dateTime: "2026-11-10T14:00:00Z" }, from: "clinic@example.com" }])),
    { lines: ["2026-11-10T14:00:00Z - clinic@example.com - Dentist"], total: 1 },
  );
  assert.deepEqual(
    senseItemLines(JSON.stringify([{ summary: "Dentist", start: "2026-11-10T14:00:00Z" }])),
    { lines: ["2026-11-10T14:00:00Z - Dentist"], total: 1 },
  );
  assert.deepEqual(senseItemLines(JSON.stringify(["plain line"])), { lines: ["plain line"], total: 1 });
  assert.deepEqual(senseItemLines("first line\nsecond line\n"), { lines: ["first line", "second line"], total: 2 });
  assert.deepEqual(senseItemLines("  "), { lines: [], total: 0 });
  // A sparse item still yields no line; absent or null fields
  // keep their standing drop, and a null `items` still reads
  // as text lines.
  assert.deepEqual(senseItemLines(JSON.stringify([{ note: "nothing picked" }])), { lines: [], total: 0 });
  assert.deepEqual(senseItemLines(JSON.stringify([{ summary: "Dentist", start: null, from: null }])), { lines: ["Dentist"], total: 1 });
  assert.deepEqual(senseItemLines(JSON.stringify({ items: null })), { lines: ['{"items":null}'], total: 1 });
  assert.deepEqual(senseItemLines(JSON.stringify({ other: 1 })), { lines: ['{"other":1}'], total: 1 });
  assert.deepEqual(senseItemLines(JSON.stringify({ items: [] })), { lines: [], total: 0 });
});

test("brief sense fields: one misshapen item poisons the whole section, not just itself", () => {
  assert.throws(
    () => senseItemLines(JSON.stringify([{ summary: "Good event" }, { summary: 42 }])),
    (e: unknown) => e instanceof Error && e.message === NAMED,
  );
});

test("brief sense fields: a misshapen sense reads unavailable in the assembled brief, never empty", async () => {
  const f = fixture();
  try {
    const brief = await buildBrief(f.root, {
      now: NOW,
      env: f.env,
      runner: runnerFor(
        JSON.stringify([{ summary: 42 }, { summary: { text: "MARKER-9f3a7-secret" } }]),
        JSON.stringify([{ subject: "Rent receipt", from: "landlord@example.com" }]),
      ),
    });
    const byName = Object.fromEntries(brief.sections.map(s => [s.name, s]));
    assert.equal(byName["Today"].state, "unavailable");
    assert.deepEqual(byName["Today"].lines, ["Not readable this time: the sense returned an unreadable reply."]);
    assert.equal(byName["Mail"].state, "ok");
    assert.equal(brief.sections.length, 5, "no section is silently dropped");
    assert.ok(!brief.text.includes("MARKER-9f3a7"), "no payload byte enters the brief text");
    assert.ok(!brief.text.includes("Nothing on today's calendar"), "the misshapen day never reads as an empty morning");
    const briefLines = readActivity(f.root, 50).filter(a => a.kind === "brief");
    assert.equal(briefLines.length, 1);
    assert.ok(briefLines[0].summary.includes("today=unavailable"), "the ledger records the section unavailable");
    assert.ok(briefLines[0].summary.includes("mail=ok"));
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test("brief sense fields: one good item beside a misshapen one still reads unavailable, and the good item never leaks", async () => {
  const f = fixture();
  try {
    const brief = await buildBrief(f.root, {
      now: NOW,
      env: f.env,
      runner: runnerFor(
        JSON.stringify([{ summary: "Good event" }, { summary: 42 }]),
        JSON.stringify([{ subject: "Rent receipt", from: "landlord@example.com" }]),
      ),
    });
    const byName = Object.fromEntries(brief.sections.map(s => [s.name, s]));
    assert.equal(byName["Today"].state, "unavailable");
    assert.ok(!brief.text.includes("Good event"), "the section carries the fixed line only, never partial evidence");
    assert.equal(byName["Mail"].state, "ok");
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});
