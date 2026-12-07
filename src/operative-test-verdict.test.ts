import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { proposeAction, decideAction } from "./actions.js";
import { saveApprovalPolicy } from "./approval-policy.js";
import { proposeDelegation, getDelegation } from "./coding-operatives.js";
import { ChatStore } from "./chats.js";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function repoWithPackage(pkgJson: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "sam-op-verdict-repo-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "operative@example.com"]);
  git(dir, ["config", "user.name", "Operative Test"]);
  writeFileSync(join(dir, "README.md"), "base\n");
  if (pkgJson !== null) writeFileSync(join(dir, "package.json"), pkgJson);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "base"]);
  return dir;
}

async function testResultFor(pkgJson: string | null, label: string): Promise<string | null | undefined> {
  const root = mkdtempSync(join(tmpdir(), "sam-op-verdict-"));
  const source = repoWithPackage(pkgJson);
  const bin = join(root, "fake-adapter.sh");
  writeFileSync(bin, "#!/bin/sh\necho hello-from-adapter\necho worked > note.txt\n", { mode: 0o700 });
  chmodSync(bin, 0o700);
  const savedBin = process.env.SAM_CODEX_BIN;
  const savedKey = process.env.CODEX_API_KEY;
  process.env.SAM_CODEX_BIN = bin;
  process.env.CODEX_API_KEY = "test-key";
  try {
    const db = new ChatStore(root);
    const chat = db.create("Operative verdict report");
    db.close();
    saveApprovalPolicy(root, { mode: "off", autoKinds: [] });
    const job = proposeDelegation(root, { actor: "sam", adapter: "codex", repo: source, branch: "sam/verdict-" + label, prompt: "write a note", chatId: chat.id, timeoutMs: 15_000 },
      (detail, title) => proposeAction(root, { actor: "sam", kind: "delegate", title, detail, chatId: chat.id }));
    await decideAction(root, job.actionId!, true);
    return getDelegation(root, job.id)?.testResult;
  } finally {
    if (savedBin === undefined) delete process.env.SAM_CODEX_BIN; else process.env.SAM_CODEX_BIN = savedBin;
    if (savedKey === undefined) delete process.env.CODEX_API_KEY; else process.env.CODEX_API_KEY = savedKey;
    rmSync(root, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  }
}

// The operative test verdict grades the package.json shapes it
// keys on (hourly run 2026-12-04 13:04 EST): a scripts carried
// as a string or an array, a test carried as a number or an
// object, and a whole manifest that parses as a bare JSON scalar
// or array all used to resolve "not-run: no test script" - the
// verdict that claims the repo has no test script - while the
// delegation finish path stores that verdict as testResult and
// the reviewer reads it to judge whether the operative's work
// was verified. Each misshapen shape now reads its own
// malformed verdict, never "no test script" and never a throw.
// Absent or null scripts / test keep the standing "no test
// script" read, and the legitimate shapes stay legitimate: a
// good test script that passes reads "passed", one that fails
// reads "failed", and unparseable JSON keeps "unreadable".
test("malformed package.json shapes read malformed verdicts, never no-test-script", async () => {
  assert.equal(await testResultFor(JSON.stringify({ name: "x", scripts: "jest" }), "scripts-string"), "not-run: package.json scripts malformed");
  assert.equal(await testResultFor(JSON.stringify({ name: "x", scripts: ["jest"] }), "scripts-array"), "not-run: package.json scripts malformed");
  assert.equal(await testResultFor(JSON.stringify({ name: "x", scripts: { test: 42 } }), "test-number"), "not-run: package.json test script malformed");
  assert.equal(await testResultFor(JSON.stringify({ name: "x", scripts: { test: { cmd: "jest" } } }), "test-object"), "not-run: package.json test script malformed");
  assert.equal(await testResultFor(JSON.stringify("hello"), "scalar-manifest"), "not-run: package.json malformed");
  assert.equal(await testResultFor(JSON.stringify([{ name: "x" }]), "array-manifest"), "not-run: package.json malformed");
});

test("legitimate and absent shapes keep their standing verdicts", async () => {
  assert.equal(await testResultFor(JSON.stringify({ name: "x", scripts: { test: "node -e \"process.exit(0)\"" } }), "good-pass"), "passed");
  assert.match(await testResultFor(JSON.stringify({ name: "x", scripts: { test: "node -e \"process.exit(1)\"" } }), "good-fail") ?? "", /^failed/);
  assert.equal(await testResultFor(JSON.stringify({ name: "x" }), "no-scripts"), "not-run: no test script");
  assert.equal(await testResultFor(JSON.stringify({ name: "x", scripts: null }), "scripts-null"), "not-run: no test script");
  assert.equal(await testResultFor(JSON.stringify({ name: "x", scripts: { test: null } }), "test-null"), "not-run: no test script");
  assert.equal(await testResultFor(JSON.stringify({ name: "x", scripts: { test: "   " } }), "test-blank"), "not-run: no test script");
  assert.equal(await testResultFor("{bad json", "unparseable"), "not-run: package.json unreadable");
  assert.equal(await testResultFor(null, "no-package"), "not-run: no package.json");
});
