import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActivity } from "./activity.js";
import { assertCodeWriteLineCounts, codeWrites } from "./code.js";

// Code write line-count grading (gap found 2026-12-05,
// hourly run 13:04 EST, proven in that run's research):
// codeWrites cast each stored line straight to
// CodeWriteRecord and admitted it only on a string
// path, so addedLines and removedLines rode the fold
// ungraded while the CLI writes list, the sam_code
// status payload, and the coding loop's persisted
// changes and close summary quoted them raw. A stored
// "abc" beside a stored -5 and a stored 2.5 / "3" all
// read back raw. The fold now grades every admitted
// record's two counts and a grade failure rides the
// read seam's standing fail-closed handling: one
// code-write-failed "read" line for "ledger" and a
// rethrow - the readers surface the error instead of
// an impossible line count, and the coding loop's
// slice over the fold never shifts on a skipped
// record. The stored value never enters the line: it
// is a stored value, not a shape fact.
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sam-code-write-line-counts-shape-"));
}

const AT = "2026-12-05T13:00:00.000Z";

/** Write code-write records straight into the ledger,
 *  the shape a pre-grade record or a hand edit leaves. */
function seedRecords(root: string, rows: Array<Record<string, unknown>>): void {
  mkdirSync(join(root, ".sam"), { recursive: true });
  writeFileSync(join(root, ".sam", "code-writes.jsonl"),
    rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function record(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    at: AT, actor: "sam", path: "a.ts", created: true,
    beforeHash: null, afterHash: "h1",
    addedLines: 10, removedLines: 2, diff: "d", ...over,
  };
}

test("code-write-line-counts-shape: the grade dies named on every count that is not a non-negative integer", () => {
  for (const bad of ["abc", "3", -5, 2.5, NaN, Infinity, -Infinity, null, undefined, true, false, { n: 3 }, [3]]) {
    assert.throws(
      () => assertCodeWriteLineCounts(record({ addedLines: bad }) as never),
      /Code write addedLines is not a non-negative integer/,
    );
    assert.throws(
      () => assertCodeWriteLineCounts(record({ removedLines: bad }) as never),
      /Code write removedLines is not a non-negative integer/,
    );
  }
  for (const good of [0, 1, 10, 100000]) {
    assert.doesNotThrow(() => assertCodeWriteLineCounts(record({ addedLines: good, removedLines: good }) as never));
  }
});

test("code-write-line-counts-shape: the grade's error never carries the stored value", () => {
  assert.throws(
    () => assertCodeWriteLineCounts(record({ addedLines: "abc12345secret" }) as never),
    (error: unknown) => error instanceof Error && !error.message.includes("abc12345secret"),
  );
});

test("code-write-line-counts-shape: a poisoned count fails the fold closed with exactly one ledger line, never a raw count", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ path: "b.ts", addedLines: "abc", removedLines: -5 })]);
    assert.throws(() => codeWrites(root, 100), /Code write addedLines is not a non-negative integer/);
    const failed = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "code-write-failed" });
    assert.equal(failed.length, 1);
    assert.match(failed[0].summary, /^Code write read failed for ledger: Code write addedLines is not a non-negative integer$/);
    assert.doesNotMatch(failed[0].summary, /abc/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("code-write-line-counts-shape: a stored fraction dies named on the removed leg, and a clean store still reads its exact counts", () => {
  const root = scratch();
  try {
    seedRecords(root, [record(), record({ path: "b.ts", removedLines: 2.5 })]);
    assert.throws(() => codeWrites(root, 100), /Code write removedLines is not a non-negative integer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const clean = scratch();
  try {
    seedRecords(clean, [record(), record({ path: "b.ts", created: false, addedLines: 0, removedLines: 7 })]);
    const writes = codeWrites(clean, 100);
    assert.equal(writes.length, 2);
    assert.equal(writes[0].addedLines, 10);
    assert.equal(writes[0].removedLines, 2);
    assert.equal(writes[1].addedLines, 0);
    assert.equal(writes[1].removedLines, 7);
    assert.equal(readActivity(clean, Number.MAX_SAFE_INTEGER, { kind: "code-write-failed" }).length, 0);
  } finally { rmSync(clean, { recursive: true, force: true }); }
});

test("code-write-line-counts-shape: a record with no string path keeps its not-admitted contract, and torn lines stay ignored", () => {
  const root = scratch();
  try {
    // A record whose path is not a string was never
    // admitted by the fold and still is not - that
    // filter is the standing contract, unchanged by
    // this grade; its counts are never reached, however
    // poisoned. A torn line was never a record.
    mkdirSync(join(root, ".sam"), { recursive: true });
    writeFileSync(join(root, ".sam", "code-writes.jsonl"),
      JSON.stringify(record({ path: 42, addedLines: "abc", removedLines: -5 })) + "\n" +
      JSON.stringify(record({ path: null, addedLines: 2.5 })) + "\n" +
      "{torn line\n");
    const writes = codeWrites(root, 100);
    assert.equal(writes.length, 0);
    assert.equal(readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "code-write-failed" }).length, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
