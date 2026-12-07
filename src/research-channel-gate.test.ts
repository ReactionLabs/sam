import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetReachCache } from "./reach.js";
import { resolveResearchChannel } from "./research.js";

// The channel gate for the research start door (#110): the
// door's --channel names a channel in agent-reach's live
// declaration, a registry-class value, and an undeclared name
// used to ride straight into the run - every gather then read
// reach's BAD_INPUT as zero sources and the run closed failed
// by name for a typo the door could have refused up front.
// resolveResearchChannel now resolves the name through reach's
// own ONE source (reachChannelBlocker over the live
// declaration) before a run is created. Availability is the
// exception, by reach's own contract: when the channel list is
// unreadable (agent-reach not installed), the resolution reads
// null and the run proceeds - its gathers read the channel's
// verdict as data and the run closes failed by name if nothing
// can be gathered, never refused at the door for a state the
// operator can fix after the run exists.

function stubBin(root: string): string {
  const path = join(root, "agent-reach-stub.js");
  writeFileSync(path, `
const a = process.argv.slice(2);
if (a[0] === "channels") {
  console.log(JSON.stringify({ channels: [{ id: "web", actions: ["search", "read"] }, { id: "youtube", actions: ["search", "read"] }] }));
} else {
  console.log(JSON.stringify({ ok: false, error: { code: "BAD_INPUT", message: "unhandled" } }));
}
`);
  return path;
}

test("research channel gate: a declared channel reads no blocker; an undeclared one names the registry with the fold correction", async () => {
  const root = mkdtempSync(join(tmpdir(), "sam-research-channel-gate-"));
  try {
    const env = { ...process.env, SAM_AGENT_REACH_BIN: stubBin(root) };
    resetReachCache();
    assert.equal(await resolveResearchChannel("web", env), null);
    assert.equal(await resolveResearchChannel("youtube", env), null);
    // The lookup folds case, as reach's own calls always have.
    assert.equal(await resolveResearchChannel("WEB", env), null);
    const blocker = await resolveResearchChannel("nosuchchannel", env);
    assert.ok(blocker?.includes("Unknown channel \"nosuchchannel\""), blocker ?? "");
    assert.ok(blocker?.includes("web") && blocker?.includes("youtube"), blocker ?? "");
    const folded = await resolveResearchChannel("you-tube", env);
    assert.ok(folded?.includes("Did you mean \"youtube\"?"), folded ?? "");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("research channel gate: an unreadable channel list is availability, not a refusal", async () => {
  const env = { ...process.env, SAM_AGENT_REACH_BIN: "/nonexistent/agent-reach" };
  resetReachCache();
  assert.equal(await resolveResearchChannel("web", env), null);
});
