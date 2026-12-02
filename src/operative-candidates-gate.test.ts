import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperativeRegistry, declaredOperativeCapabilities, findCapabilitiesForOperativeCandidates, operativeCandidatesBlocker } from "./operatives.js";

// The capability gate for the operative candidates door
// (refusal-class sweep, 2026-12-02): `sam operative
// candidates <capabilities>` rode
// OperativeRegistry.candidates with the raw list, and
// that seam answers any undeclared capability with []
// by contract (the filter matches no operative), so a
// phantom capability, a separator-folded form of a
// declared capability ("code_review" for
// "code-review"), and a declared capability whose
// operatives are all offline, paused, stale, or at
// capacity all printed [] and exited 0, byte-identical
// (scratch proof 2026-12-02: exact "code-review" read
// its operative back while "nosuchcap", "code_review",
// and the mixed "code-review,nosuchcap" all printed
// [] exit 0 - the mixed list even hid the real
// operative; the case-folded "Code-Review" died on the
// seam's bare "Invalid capabilities", naming no
// registry and offering no correction). The CLI door
// now resolves EVERY given capability FIRST through
// operativeCandidatesBlocker /
// findCapabilitiesForOperativeCandidates in
// operatives.ts (the declared-capability union read
// off the registry's list() - the ONE source) and
// rides only the resolved canonical capabilities into
// candidates. candidates keeps its [] / throw
// contract for internal callers (it has none today
// beyond this door). Writer-set grading: every
// declared capability was written by
// OperativeRegistry.register with identifier
// validation, deduped and sorted per operative, and
// operatives are never deleted (state flips only), so
// the union is exactly the stored capability set and
// gating phantom capabilities out phantoms out no
// stored capability; the unfiltered list still shows
// every record.

function fresh(): { path: string; liveId: string; offlineId: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sam-operative-candidates-gate-"));
  const path = join(dir, "missions.db");
  const reg = new OperativeRegistry(path);
  let liveId = "";
  let offlineId = "";
  try {
    const live = reg.register({ name: "worker-live", adapter: "codex", capabilities: ["code-review", "deep-research"] });
    liveId = live.id;
    reg.setState(live.id, "available");
    reg.heartbeat(live.id);
    const offline = reg.register({ name: "worker-offline", adapter: "claude-code", capabilities: ["data-entry"] });
    offlineId = offline.id;
  } finally { reg.close(); }
  return { path, liveId, offlineId, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

test("operative candidates gate: exact declared capabilities read no blocker, resolve canonical, and read their candidates back", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.equal(operativeCandidatesBlocker(reg, ["code-review"]), null);
    assert.equal(operativeCandidatesBlocker(reg, ["code-review", "deep-research"]), null);
    assert.deepEqual(findCapabilitiesForOperativeCandidates(reg, ["deep-research", "code-review"]), ["deep-research", "code-review"]);
    const found = reg.candidates(findCapabilitiesForOperativeCandidates(reg, ["code-review"]));
    assert.equal(found.length, 1);
    assert.equal(found[0]?.id, f.liveId);
    // An exact declared capability whose only operative is offline
    // still passes the gate and reads [] - now provably about a
    // declared capability, not a typo.
    assert.equal(operativeCandidatesBlocker(reg, ["data-entry"]), null);
    assert.deepEqual(reg.candidates(findCapabilitiesForOperativeCandidates(reg, ["data-entry"])), []);
  } finally { reg.close(); f.cleanup(); }
});

test("operative candidates gate: an unknown capability refuses naming the declared capabilities only", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    const refusal = operativeCandidatesBlocker(reg, ["nosuchcap"]);
    assert.equal(refusal, "Unknown capability \"nosuchcap\" in operative candidates filter. Declared capabilities: code-review, data-entry, deep-research");
    // No operative id, name, adapter, or state ever enters a refusal.
    assert.ok(!refusal!.includes(f.liveId));
    assert.ok(!refusal!.includes("worker-live"));
    assert.ok(!refusal!.includes("codex"));
    assert.ok(!refusal!.includes("available"));
    assert.throws(() => findCapabilitiesForOperativeCandidates(reg, ["nosuchcap"]), new Error(refusal as string));
    // A mixed list refuses on its phantom half, even when the
    // exact half would have matched a live operative.
    assert.equal(operativeCandidatesBlocker(reg, ["code-review", "nosuchcap"]), refusal);
  } finally { reg.close(); f.cleanup(); }
});

test("operative candidates gate: folded forms refuse with the one fold correction, and an ambiguous fold names none", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.equal(
      operativeCandidatesBlocker(reg, ["code_review"]),
      "Unknown capability \"code_review\" in operative candidates filter. Declared capabilities: code-review, data-entry, deep-research. Did you mean \"code-review\"?",
    );
    assert.equal(
      operativeCandidatesBlocker(reg, ["Code-Review"]),
      "Unknown capability \"Code-Review\" in operative candidates filter. Declared capabilities: code-review, data-entry, deep-research. Did you mean \"code-review\"?",
    );
    assert.equal(
      operativeCandidatesBlocker(reg, ["DEEP RESEARCH"]),
      "Unknown capability \"DEEP RESEARCH\" in operative candidates filter. Declared capabilities: code-review, data-entry, deep-research. Did you mean \"deep-research\"?",
    );
    assert.throws(() => findCapabilitiesForOperativeCandidates(reg, ["code_review"]), /Did you mean "code-review"\?/);
  } finally { reg.close(); f.cleanup(); }
  // Two declared capabilities that fold the same way leave the
  // correction ambiguous, so none is offered.
  const dir = mkdtempSync(join(tmpdir(), "sam-operative-candidates-gate-"));
  const reg2 = new OperativeRegistry(join(dir, "missions.db"));
  try {
    reg2.register({ name: "worker-a", adapter: "codex", capabilities: ["code-review"] });
    reg2.register({ name: "worker-b", adapter: "codex", capabilities: ["code_review"] });
    assert.equal(
      operativeCandidatesBlocker(reg2, ["CodeReview"]),
      "Unknown capability \"CodeReview\" in operative candidates filter. Declared capabilities: code-review, code_review",
    );
  } finally { reg2.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("operative candidates gate: an empty list or empty name refuses naming the declared capabilities, and an empty registry reads none", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.equal(
      operativeCandidatesBlocker(reg, []),
      "Unknown capability \"\" in operative candidates filter. Declared capabilities: code-review, data-entry, deep-research",
    );
    assert.equal(
      operativeCandidatesBlocker(reg, [""]),
      "Unknown capability \"\" in operative candidates filter. Declared capabilities: code-review, data-entry, deep-research",
    );
  } finally { reg.close(); f.cleanup(); }
  const dir = mkdtempSync(join(tmpdir(), "sam-operative-candidates-gate-"));
  const empty = new OperativeRegistry(join(dir, "missions.db"));
  try {
    assert.equal(
      operativeCandidatesBlocker(empty, ["nosuchcap"]),
      "Unknown capability \"nosuchcap\" in operative candidates filter. Declared capabilities: none",
    );
  } finally { empty.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("operative candidates gate: every stored capability passes the gate (the writer set is the declared union alone)", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.deepEqual(declaredOperativeCapabilities(reg), ["code-review", "data-entry", "deep-research"]);
    for (const operative of reg.list()) {
      for (const capability of operative.capabilities) {
        assert.equal(operativeCandidatesBlocker(reg, [capability]), null);
      }
    }
    assert.equal(operativeCandidatesBlocker(reg, declaredOperativeCapabilities(reg)), null);
    assert.equal(reg.list().length, 2);
  } finally { reg.close(); f.cleanup(); }
});

test("operative candidates gate: candidates itself keeps its permissive contract for internal callers", () => {
  const f = fresh();
  const reg = new OperativeRegistry(f.path);
  try {
    assert.deepEqual(reg.candidates(["nosuchcap"]), []);
    assert.throws(() => reg.candidates(["Code-Review"]), /Invalid capabilities/);
    assert.equal(reg.candidates(["code-review"]).length, 1);
  } finally { reg.close(); f.cleanup(); }
});
