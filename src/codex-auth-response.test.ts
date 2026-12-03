import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeCodexCode, startCodexDevice, startCodexLogin } from "./codex-auth.js";

// The codex auth readers' failure shapes (2026-12-03, hourly run
// 12:04 EST): postForm (exchange + refresh) and startCodexDevice
// called response.json() unguarded and graded nothing it parsed, so
// a non-JSON body threw a raw SyntaxError echoing the token
// endpoint's body bytes, a JSON null body threw a raw TypeError, and
// a non-JSON body on an HTTP error masked the status the standing
// HTTP line exists to report. The misshapen class now dies on the
// named invalid-response / not-valid-JSON errors, carrying no body
// bytes; an HTTP failure keeps its standing line whatever its body
// looks like; the legitimate shapes are pinned unmoved below.
function scratch(): string { return mkdtempSync(join(tmpdir(), "sam-codex-resp-")); }
const fetchBody = (body: string, status = 200) => (async () => new Response(body, { status, headers: { "Content-Type": "application/json" } })) as typeof fetch;
const named = (message: string) => (e: unknown) => {
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof TypeError));
  assert.ok(!(e instanceof SyntaxError));
  assert.equal(e.message, message);
  return true;
};
async function exchangeWith(body: string, status = 200): Promise<unknown> {
  const root = scratch();
  try {
    const started = startCodexLogin(root);
    return await exchangeCodexCode(root, "auth-code", started.state, { fetchImpl: fetchBody(body, status) });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("codex-auth-response: a non-JSON token body dies on the named not-valid-JSON error, no body bytes", async () => {
  const root = scratch();
  try {
    const started = startCodexLogin(root);
    await assert.rejects(
      () => exchangeCodexCode(root, "auth-code", started.state, { fetchImpl: fetchBody("<html>gateway marker-511</html>") }),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.ok(!(e instanceof SyntaxError));
        assert.equal(e.message, "Codex token endpoint returned a response that was not valid JSON");
        assert.ok(!e.message.includes("marker-511"));
        return true;
      },
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("codex-auth-response: a JSON null token body dies named, not on a raw TypeError", async () => {
  await assert.rejects(() => exchangeWith("null"), named("Codex token endpoint returned an invalid response"));
});

test("codex-auth-response: a JSON array token body dies named", async () => {
  await assert.rejects(() => exchangeWith("[]"), named("Codex token endpoint returned an invalid response"));
});

test("codex-auth-response: a bare-string token body dies named", async () => {
  await assert.rejects(() => exchangeWith('"hello"'), named("Codex token endpoint returned an invalid response"));
});

test("codex-auth-response: a non-JSON body on an HTTP error keeps the standing HTTP failure line", async () => {
  await assert.rejects(() => exchangeWith("<html>gateway marker-512</html>", 500), named("Codex token request failed (HTTP 500)"));
});

test("codex-auth-response: a JSON body on an HTTP error keeps the standing HTTP failure line", async () => {
  await assert.rejects(() => exchangeWith(JSON.stringify({ error: "invalid_grant" }), 400), named("Codex token request failed (HTTP 400)"));
});

test("codex-auth-response: a good token body still exchanges", async () => {
  const state = await exchangeWith(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 3600 })) as { loggedIn: boolean };
  assert.equal(state.loggedIn, true);
});

test("codex-auth-response: a token body with no access token keeps the standing no-access-token line", async () => {
  await assert.rejects(() => exchangeWith(JSON.stringify({ refresh_token: "r" })), named("Codex token response had no access token"));
});

test("codex-auth-response: a non-JSON device body dies on the named not-valid-JSON error, no body bytes", async () => {
  await assert.rejects(() => startCodexDevice(fetchBody("<html>gateway marker-513</html>")), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.ok(!(e instanceof SyntaxError));
    assert.equal(e.message, "Codex device authorization returned a response that was not valid JSON");
    assert.ok(!e.message.includes("marker-513"));
    return true;
  });
});

test("codex-auth-response: a JSON null device body dies named, not on a raw TypeError", async () => {
  await assert.rejects(() => startCodexDevice(fetchBody("null")), named("Codex device authorization returned an invalid response"));
});

test("codex-auth-response: a bare-string device body dies named", async () => {
  await assert.rejects(() => startCodexDevice(fetchBody('"hello"')), named("Codex device authorization returned an invalid response"));
});

test("codex-auth-response: a device body with a non-string user code dies named", async () => {
  await assert.rejects(
    () => startCodexDevice(fetchBody(JSON.stringify({ verification_uri: "https://auth.openai.com/codex/device", user_code: 1234 }))),
    named("Codex device authorization returned an invalid response"),
  );
});

test("codex-auth-response: a device body missing its fields keeps the standing did-not-return-a-URL line", async () => {
  await assert.rejects(() => startCodexDevice(fetchBody(JSON.stringify({ device_code: "dev" }))), named("Codex device authorization did not return a URL"));
});

test("codex-auth-response: a good device body still returns its URL and code", async () => {
  const started = await startCodexDevice(fetchBody(JSON.stringify({ verification_uri: "https://auth.openai.com/codex/device", user_code: "ABCD-EFGH", device_code: "dev" })));
  assert.equal(started.verificationUri, "https://auth.openai.com/codex/device");
  assert.equal(started.userCode, "ABCD-EFGH");
});
