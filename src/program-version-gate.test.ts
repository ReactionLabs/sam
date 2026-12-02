import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { samVersion } from "./daemon-auth.js";

// The program version gate (refusal-class sweep,
// 2026-12-02): `sam --version` - and every subcommand's
// --version, the flag that exposed the battery show
// collision at 06:04 - printed "0.1.0" from a literal
// hardcoded at the program declaration, while
// package.json says 0.3.0 and samVersion() in
// daemon-auth.ts (the ONE source the daemon reports
// and doctor's runtime line and daemon-version check
// ride) reads 0.3.0 from that same package.json. Proof
// before the fix, local and live box: `node dist/cli.js
// --version` printed 0.1.0 exit 0 beside package.json
// 0.3.0 and samVersion() 0.3.0, so the CLI contradicted
// its own doctor on the same install and a script
// consuming --version (the natural version pin check)
// recorded a version this code never was. The program
// declaration now rides samVersion() - no second
// literal, no new source - so the version the flag
// prints is the version doctor compares the daemon
// against, by construction. samVersion keeps its
// contract for its existing callers (daemon, doctor).
// Writer-set grading: package.json's version is bumped
// by hand at release time and is the only version
// record the install carries; nothing else writes a
// version string, so riding the reader phantoms out no
// recorded version.

function packageVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  return (JSON.parse(raw) as { version: string }).version;
}

function runCli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("program version gate: samVersion reads the package version, the ONE source", () => {
  assert.equal(samVersion(), packageVersion());
});

test("program version gate: the CLI source carries no version literal of its own", () => {
  const src = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\.version\("[0-9]/);
  assert.match(src, /\.version\(samVersion\(\)\)/);
});

test("program version gate: sam --version prints the package version and exits 0", () => {
  const r = runCli("--version");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), packageVersion());
});

test("program version gate: a subcommand --version prints the same true version", () => {
  const r = runCli("battery", "show", "--version");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), packageVersion());
});

test("program version gate: the printed version is the version doctor compares against", () => {
  const r = runCli("--version");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), samVersion());
});
