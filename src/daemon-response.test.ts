import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import { requestDaemon, socketPath } from "./daemon.js";
import { loadOrCreateDaemonToken } from "./daemon-auth.js";

// The daemon reply reader graded nothing it parsed (gap found
// 2026-12-03, hourly run 17:04 EST): requestDaemon JSON.parsed
// the reply line and cast it to DaemonReply, so a number, a
// bare string, an array, and an empty object all resolved as
// replies whose ok reads undefined, a null reply resolved null
// (a caller's reply.ok then died on a raw TypeError),
// {"ok":"yes"} read as a healthy daemon on the truthiness
// checks the CLI status door and doctor's version check key
// on, and a string pid passed untouched - while serveDaemon's
// stale-socket probe treats any resolution as a live daemon.
// The reply must be a plain object, its ok a boolean, and a
// present pid / uptime a number and a present instance /
// version / error a string, else the request rejects with
// "Invalid daemon response" (the standing name the non-JSON
// case already throws; no reply bytes enter it). Legitimate
// shapes pinned unmoved: the ping reply, the stop reply, and
// an ok:false refusal all resolve exactly as before.

async function withFakeDaemon<T>(line: string, run: (dir: string, env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "sam-daemon-response-"));
  const env: NodeJS.ProcessEnv = { ...process.env, SAM_VAULT_DIR: join(dir, "vault") };
  loadOrCreateDaemonToken(dir, env);
  mkdirSync(join(dir, ".sam"), { recursive: true });
  const server: Server = createServer(socket => { socket.on("data", () => socket.end(line + "\n")); });
  await new Promise<void>(resolveListen => server.listen(socketPath(dir), resolveListen));
  try { return await run(dir, env); }
  finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
}

async function resolved(line: string) {
  return withFakeDaemon(line, (dir, env) => requestDaemon(dir, "ping", 1500, env));
}

async function rejected(line: string): Promise<string> {
  try { await resolved(line); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("requestDaemon resolved a misshapen reply: " + line);
}

test("a numeric daemon reply is refused by name, not resolved as a reply", async () => {
  assert.equal(await rejected("42"), "Invalid daemon response");
});

test("a bare-string daemon reply is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify("daemon")), "Invalid daemon response");
});

test("a null daemon reply is refused by name instead of resolving null", async () => {
  assert.equal(await rejected("null"), "Invalid daemon response");
});

test("an array daemon reply is refused by name", async () => {
  assert.equal(await rejected("[]"), "Invalid daemon response");
});

test("an empty-object daemon reply (no ok) is refused by name", async () => {
  assert.equal(await rejected("{}"), "Invalid daemon response");
});

test("a daemon reply whose ok is a string is refused by name, not read as healthy", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: "yes", version: "0.3.0" })), "Invalid daemon response");
});

test("a daemon reply with a string pid is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: "not-a-pid", uptime: 5 })), "Invalid daemon response");
});

test("a daemon reply with a string uptime is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: 123, uptime: "soon" })), "Invalid daemon response");
});

test("a daemon reply with a numeric version is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: 123, version: 3 })), "Invalid daemon response");
});

test("the refusal carries no reply bytes", async () => {
  const marker = "REPLY-MARKER-7f3a";
  const message = await rejected(JSON.stringify({ ok: marker }));
  assert.equal(message, "Invalid daemon response");
  assert.equal(message.includes(marker), false);
});

test("a good ping reply resolves exactly as carried", async () => {
  const reply = await resolved(JSON.stringify({ ok: true, pid: 123, instance: "abc", uptime: 5, version: "0.3.0" }));
  assert.deepEqual(reply, { ok: true, pid: 123, instance: "abc", uptime: 5, version: "0.3.0" });
});

test("a good stop reply (ok + pid only) resolves exactly as carried", async () => {
  const reply = await resolved(JSON.stringify({ ok: true, pid: 123 }));
  assert.deepEqual(reply, { ok: true, pid: 123 });
});

test("an ok:false refusal resolves exactly as carried", async () => {
  const reply = await resolved(JSON.stringify({ ok: false, error: "Unauthorized" }));
  assert.deepEqual(reply, { ok: false, error: "Unauthorized" });
});
