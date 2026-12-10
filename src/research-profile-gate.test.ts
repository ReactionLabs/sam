import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { createResearchRun, findResearchRunsForList, researchListProfileBlocker, researchProfileBlocker } from "./research.js";

// The profile gates for the research doors (#110): CLI
// `research start --profile` and `research list --profile`
// passed the raw profile into the run store, which names no
// registry - a run minted under a phantom profile is owned by
// no one (no profile's surface ever lists it as its own work),
// and a list filtered by a phantom profile read as a silent
// empty list, byte-identical to a registered profile that
// genuinely owns no runs. researchProfileBlocker /
// researchListProfileBlocker are the ONE sources carrying the
// refusal text over the ONE profile registry (sam plus every
// registered agent, the registry the artifact doors read): the
// doors throw the refusal before anything is created or read.
// The store functions themselves stay permissive by design (a
// profile removed after a run names it leaves the record with
// its stored profile), so they are NOT gated here.

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-research-profile-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

test("research profile gate: sam and a registered profile read no blocker", () => {
  const root = fresh();
  try {
    assert.equal(researchProfileBlocker(root, "sam"), null);
    assert.equal(researchListProfileBlocker(root, "sam"), null);
    register(root, "second-shift");
    assert.equal(researchProfileBlocker(root, "second-shift"), null);
    assert.equal(researchListProfileBlocker(root, "second-shift"), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("research profile gate: an unknown profile names the registry and the fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.equal(
      researchProfileBlocker(root, "nosuchprofile"),
      "Unknown profile \"nosuchprofile\" in research start. Valid profiles: sam, second-shift",
    );
    assert.equal(
      researchProfileBlocker(root, "Second Shift"),
      "Unknown profile \"Second Shift\" in research start. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?",
    );
    assert.equal(
      researchListProfileBlocker(root, "Second Shift"),
      "Unknown profile \"Second Shift\" in research list filter. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?",
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("research list gate: a refused list reads nothing and creates no store; a resolved profile's empty list is a true empty", () => {
  const root = fresh();
  try {
    assert.throws(() => findResearchRunsForList(root, "nosuchprofile"), /Unknown profile "nosuchprofile" in research list filter/);
    assert.deepEqual(findResearchRunsForList(root, "sam"), []);
    assert.deepEqual(findResearchRunsForList(root), []);
    const run = createResearchRun(root, { question: "What is X?" });
    assert.deepEqual(findResearchRunsForList(root, "sam").map(r => r.id), [run.id]);
    assert.deepEqual(findResearchRunsForList(root).map(r => r.id), [run.id]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
