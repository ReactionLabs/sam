import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeCodexCode, refreshCodexAccess, startCodexLogin } from "./codex-auth.js";

// The codex expires_in VALUE shapes (2026-12-04, hourly run
// 09:04 EST): the 03:04 field grading stopped at a finite
// number, while storeFromResponse keys the stored credential
// on the value itself - the stored expiresAt is now +
// expires_in seconds, the expiry the refresh clock reads. An
// expires_in carried as 40.9 or 0.5 was stored as that
// fractional lifetime, and one carried as 9007199254740993 or
// 1e13 died on a raw RangeError ("Invalid time value") out of
// Date.toISOString. A present, non-null expires_in that is
// positive must now be a safe integer whose computed expiry
// is a representable date, else the standing named
// invalid-response error, thrown before any token file is
// written, on both the exchange and the refresh path.
// Non-positive, absent, or null values keep the standing
// 3600 default, pinned unmoved below.
function scratch(): string { return mkdtempSync(join(tmpdir(), "sam-codex-expval-")); }
const NOW = 1_700_000_000_000;
const fetchBody = (body: string, status = 200) => (async () => new Response(body, { status, headers: { "Content-Type": "application/json" } })) as typeof fetch;
const named = (message: string) => (e: unknown) => {
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof TypeError));
  assert.ok(!(e instanceof SyntaxError));
  assert.ok(!(e instanceof RangeError));
  assert.equal(e.message, message);
  return true;
};
const INVALID = "Codex token endpoint returned an invalid response";

async function exchangeWith(body: string): Promise<{ state: unknown; root: string }> {
  const root = scratch();
  const started = startCodexLogin(root);
  const state = await exchangeCodexCode(root, "auth-code", started.state, { fetchImpl: fetchBody(body), now: NOW });
  return { state, root };
}
async function exchangeRejects(body: string): Promise<void> {
  const root = scratch();
  try {
    const started = startCodexLogin(root);
    await assert.rejects(
      () => exchangeCodexCode(root, "auth-code", started.state, { fetchImpl: fetchBody(body), now: NOW }),
      named(INVALID),
    );
    assert.equal(existsSync(join(root, ".sam", "codex-tokens.json")), false, "no token file is written for a misshapen lifetime");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
function stored(root: string): { refreshToken: unknown; expiresAt: string } {
  return JSON.parse(readFileSync(join(root, ".sam", "codex-tokens.json"), "utf8")) as { refreshToken: unknown; expiresAt: string };
}
const bodyWith = (expires: unknown) => JSON.stringify({ access_token: "a1", refresh_token: "r1", expires_in: expires });

test("codex-auth-expires-value: a fractional expires_in dies named and writes no token file", async () => {
  await exchangeRejects(bodyWith(40.9));
});

test("codex-auth-expires-value: a sub-second fractional expires_in dies named", async () => {
  await exchangeRejects(bodyWith(0.5));
});

test("codex-auth-expires-value: an unsafe expires_in dies named instead of a raw RangeError", async () => {
  await exchangeRejects(bodyWith(9007199254740993));
});

test("codex-auth-expires-value: a date-overflowing expires_in dies named instead of a raw RangeError", async () => {
  await exchangeRejects(bodyWith(1e13));
});

test("codex-auth-expires-value: the refresh path dies named too and keeps the stored tokens untouched", async () => {
  const { root } = await exchangeWith(bodyWith(60));
  try {
    const before = readFileSync(join(root, ".sam", "codex-tokens.json"), "utf8");
    await assert.rejects(
      () => refreshCodexAccess(root, { fetchImpl: fetchBody(JSON.stringify({ access_token: "a2", refresh_token: "r2", expires_in: 40.9 })), now: NOW + 120_000 }),
      named(INVALID),
    );
    assert.equal(readFileSync(join(root, ".sam", "codex-tokens.json"), "utf8"), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-expires-value: a good expires_in still stores its stated expiry", async () => {
  const { root } = await exchangeWith(bodyWith(7200));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 7200_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-expires-value: a large but representable expires_in still stores its stated expiry", async () => {
  const { root } = await exchangeWith(bodyWith(31_536_000));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 31_536_000_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-expires-value: a zero expires_in keeps the 3600 default", async () => {
  const { root } = await exchangeWith(bodyWith(0));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 3600_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-expires-value: a negative expires_in keeps the 3600 default", async () => {
  const { root } = await exchangeWith(bodyWith(-5));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 3600_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-expires-value: an absent expires_in keeps the 3600 default", async () => {
  const { root } = await exchangeWith(JSON.stringify({ access_token: "a1", refresh_token: "r1" }));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 3600_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-expires-value: a null expires_in keeps the 3600 default", async () => {
  const { root } = await exchangeWith(bodyWith(null));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 3600_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});
