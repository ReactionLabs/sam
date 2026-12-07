import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "./chats.js";
import { setSkillAllowlist, skillAllowlist, skillAllowlistProfileBlocker, skillAllowlistReadBlocker, skillsForProfile, findSkillAllowlistForRead } from "./skills.js";

// The read gate for the skills allowlist door: the
// allow and allow-clear doors on this registry both
// read it through skillAllowlistProfileBlocker, the
// ONE source, but `sam skills allowlist <profile>`
// rode skillAllowlist + skillsForProfile with a raw
// name, so an unknown or folded profile read as
// allowlist null - unrestricted - with the FULL
// installed library as its effective set, byte-
// identical in shape to a real profile that is
// genuinely unfenced. A folded typo ("Second Shift"
// for "second-shift") therefore read as that profile
// holding every installed skill while the real
// profile's fence was never what was read. The door
// now resolves FIRST through skillAllowlistReadBlocker
// / findSkillAllowlistForRead, this door's names over
// skillAllowlistProfileBlocker. skillAllowlist and
// skillsForProfile keep their permissive contracts
// for internal callers (the chat-side readers and the
// catalog name their profile by construction).

function fresh(): string { return mkdtempSync(join(tmpdir(), "sam-skill-allowlist-read-gate-")); }

function register(root: string, name: string): void {
  const db = new ChatStore(root);
  try { db.createAgent(name, "Test profile " + name); } finally { db.close(); }
}

function plantSkill(root: string, name: string): void {
  const dir = join(root, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: " + name + "\ndescription: Test skill " + name + "\n---\n\nSteps for " + name + ".\n");
}

test("skill allowlist read gate: sam and a registered profile read no blocker, and a null allowlist means unrestricted", () => {
  const root = fresh();
  try {
    plantSkill(root, "alpha");
    assert.equal(skillAllowlistReadBlocker(root, "sam"), null);
    assert.deepEqual(findSkillAllowlistForRead(root, "sam"), { profile: "sam", allowlist: null, effective: ["alpha"] });
    register(root, "second-shift");
    assert.equal(skillAllowlistReadBlocker(root, "second-shift"), null);
    assert.deepEqual(findSkillAllowlistForRead(root, "second-shift"), { profile: "second-shift", allowlist: null, effective: ["alpha"] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("skill allowlist read gate: an unknown profile refuses through the registry's ONE source", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = skillAllowlistReadBlocker(root, "nosuchprofile");
    assert.equal(blocker, "Unknown profile \"nosuchprofile\" in skill allowlist detail. Valid profiles: sam, second-shift");
    assert.equal(blocker, skillAllowlistProfileBlocker(root, "nosuchprofile"));
    assert.throws(() => findSkillAllowlistForRead(root, "nosuchprofile"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("skill allowlist read gate: a folded profile is refused with the one fold correction", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    const blocker = skillAllowlistReadBlocker(root, "Second Shift");
    assert.equal(blocker, "Unknown profile \"Second Shift\" in skill allowlist detail. Valid profiles: sam, second-shift. Did you mean \"second-shift\"?");
    assert.throws(() => findSkillAllowlistForRead(root, "Second Shift"), new Error(blocker as string));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("skill allowlist read gate: a fenced profile's allowlist and effective set read back through the resolved door", () => {
  const root = fresh();
  try {
    plantSkill(root, "alpha");
    plantSkill(root, "beta");
    register(root, "second-shift");
    setSkillAllowlist(root, "second-shift", ["alpha"]);
    assert.deepEqual(findSkillAllowlistForRead(root, "second-shift"), { profile: "second-shift", allowlist: ["alpha"], effective: ["alpha"] });
    setSkillAllowlist(root, "second-shift", []);
    assert.deepEqual(findSkillAllowlistForRead(root, "second-shift"), { profile: "second-shift", allowlist: [], effective: [] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("skill allowlist read gate: a refused read creates no store and reads nothing", () => {
  const root = fresh();
  try {
    register(root, "second-shift");
    assert.throws(() => findSkillAllowlistForRead(root, "Second Shift"));
    assert.equal(existsSync(join(root, ".sam", "skill-allowlists.db")), false);
    assert.equal(existsSync(join(root, ".sam", "skill-allowlists.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("skill allowlist read gate: skillAllowlist and skillsForProfile keep their permissive contracts for internal callers", () => {
  const root = fresh();
  try {
    plantSkill(root, "alpha");
    setSkillAllowlist(root, "trading", ["alpha"]);
    assert.deepEqual(skillAllowlist(root, "trading"), ["alpha"]);
    assert.equal(skillAllowlist(root, "nosuchprofile"), null);
    assert.deepEqual(skillsForProfile(root, "nosuchprofile").map(s => s.name), ["alpha"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
