import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeCodexCode, refreshCodexAccess, startCodexLogin } from "./codex-auth.js";

// The codex token FIELD shapes (2026-12-04, hourly run 03:04 EST):
// postForm's 2026-12-03 grading stopped at the envelope, while
// storeFromResponse - the one consumer both the exchange and the
// refresh ride - keys the stored credential on refresh_token
// (persisted to the token file, replayed on every refresh) and
// expires_in (the stored expiry). A refresh_token carried as a
// number or an object was stored verbatim into codex-tokens.json,
// and an expires_in carried as a string was silently read as the
// 3600 default. A present, non-null refresh_token must now be a
// string and a present, non-null expires_in a finite number, else
// the standing named invalid-response error, thrown before any
// token file is written. Absent or null fields keep their standing
// reads, pinned unmoved below.
function scratch(): string { return mkdtempSync(join(tmpdir(), "sam-codex-fields-")); }
const NOW = 1_700_000_000_000;
const fetchBody = (body: string, status = 200) => (async () => new Response(body, { status, headers: { "Content-Type": "application/json" } })) as typeof fetch;
const named = (message: string) => (e: unknown) => {
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof TypeError));
  assert.ok(!(e instanceof SyntaxError));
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
    assert.equal(existsSync(join(root, ".sam", "codex-tokens.json")), false, "no token file is written for a misshapen field");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
function stored(root: string): { refreshToken: unknown; expiresAt: string } {
  return JSON.parse(readFileSync(join(root, ".sam", "codex-tokens.json"), "utf8")) as { refreshToken: unknown; expiresAt: string };
}

test("codex-auth-token-fields: a numeric refresh_token dies named and writes no token file", async () => {
  await exchangeRejects(JSON.stringify({ access_token: "acc", refresh_token: 424242, expires_in: 3600 }));
});

test("codex-auth-token-fields: an object refresh_token dies named", async () => {
  await exchangeRejects(JSON.stringify({ access_token: "acc", refresh_token: { tok: "x" }, expires_in: 3600 }));
});

test("codex-auth-token-fields: an array refresh_token dies named", async () => {
  await exchangeRejects(JSON.stringify({ access_token: "acc", refresh_token: ["r"], expires_in: 3600 }));
});

test("codex-auth-token-fields: a boolean refresh_token dies named", async () => {
  await exchangeRejects(JSON.stringify({ access_token: "acc", refresh_token: true, expires_in: 3600 }));
});

test("codex-auth-token-fields: a string expires_in dies named instead of reading as the default", async () => {
  await exchangeRejects(JSON.stringify({ access_token: "acc", refresh_token: "ref", expires_in: "7200" }));
});

test("codex-auth-token-fields: an object expires_in dies named", async () => {
  await exchangeRejects(JSON.stringify({ access_token: "acc", refresh_token: "ref", expires_in: { seconds: 7200 } }));
});

test("codex-auth-token-fields: a boolean expires_in dies named", async () => {
  await exchangeRejects(JSON.stringify({ access_token: "acc", refresh_token: "ref", expires_in: true }));
});

test("codex-auth-token-fields: the refresh path dies named too and keeps the stored tokens untouched", async () => {
  const { root } = await exchangeWith(JSON.stringify({ access_token: "acc", refresh_token: "ref-1", expires_in: 30 }));
  try {
    const before = readFileSync(join(root, ".sam", "codex-tokens.json"), "utf8");
    await assert.rejects(
      () => refreshCodexAccess(root, { fetchImpl: fetchBody(JSON.stringify({ access_token: "acc-2", refresh_token: 99, expires_in: 3600 })), now: NOW + 120_000 }),
      named(INVALID),
    );
    assert.equal(readFileSync(join(root, ".sam", "codex-tokens.json"), "utf8"), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-token-fields: a good body still exchanges and stores its stated expiry", async () => {
  const { state, root } = await exchangeWith(JSON.stringify({ access_token: "acc", refresh_token: "ref", expires_in: 7200 }));
  try {
    assert.equal((state as { loggedIn: boolean }).loggedIn, true);
    assert.equal(stored(root).refreshToken, "ref");
    assert.equal(stored(root).expiresAt, new Date(NOW + 7200_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-token-fields: an absent expires_in keeps the 3600 default", async () => {
  const { root } = await exchangeWith(JSON.stringify({ access_token: "acc", refresh_token: "ref" }));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 3600_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-token-fields: a null expires_in keeps the 3600 default", async () => {
  const { root } = await exchangeWith(JSON.stringify({ access_token: "acc", refresh_token: "ref", expires_in: null }));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 3600_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-token-fields: a non-positive numeric expires_in keeps the 3600 default", async () => {
  const { root } = await exchangeWith(JSON.stringify({ access_token: "acc", refresh_token: "ref", expires_in: 0 }));
  try {
    assert.equal(stored(root).expiresAt, new Date(NOW + 3600_000).toISOString());
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-token-fields: a refresh with no refresh_token keeps the previous one", async () => {
  const { root } = await exchangeWith(JSON.stringify({ access_token: "acc", refresh_token: "ref-1", expires_in: 30 }));
  try {
    const out = await refreshCodexAccess(root, { fetchImpl: fetchBody(JSON.stringify({ access_token: "acc-2", expires_in: 3600 })), now: NOW + 120_000 });
    assert.equal(out.refreshed, true);
    assert.equal(stored(root).refreshToken, "ref-1");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-token-fields: a refresh with a null refresh_token keeps the previous one", async () => {
  const { root } = await exchangeWith(JSON.stringify({ access_token: "acc", refresh_token: "ref-1", expires_in: 30 }));
  try {
    const out = await refreshCodexAccess(root, { fetchImpl: fetchBody(JSON.stringify({ access_token: "acc-2", refresh_token: null, expires_in: 3600 })), now: NOW + 120_000 });
    assert.equal(out.refreshed, true);
    assert.equal(stored(root).refreshToken, "ref-1");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
