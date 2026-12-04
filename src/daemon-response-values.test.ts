import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import { requestDaemon, socketPath } from "./daemon.js";
import { loadOrCreateDaemonToken } from "./daemon-auth.js";

// The daemon reply pid and uptime VALUE shapes (2026-12-04,
// hourly run 10:04 EST): the 2026-12-03 17:04 grading stopped
// at typeof number, while the real daemon sends pid =
// process.pid (a positive integer) and uptime = Date.now() -
// started (a non-negative integer millisecond count), and
// the CLI daemon status door prints the reply verbatim while
// serveDaemon's stale-socket probe treats any resolution as
// a live daemon. A pid carried as 123.5, -5, or 0 resolved
// as that pid, one carried as 9007199254740993 resolved
// silently rounded to 9007199254740992, and an uptime carried
// as 5.5, -5, or 9007199254740993 resolved likewise. A
// present pid must now be a positive safe integer and a
// present uptime a non-negative safe integer, under the
// standing named error ("Invalid daemon response", no reply
// bytes). Legitimate shapes pinned unmoved: the good ping
// reply (including uptime 0), the stop reply, and an
// ok:false refusal.

async function withFakeDaemon<T>(line: string, run: (dir: string, env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "sam-daemon-values-"));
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

test("daemon-response-values: a fractional pid is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: 123.5, uptime: 5 })), "Invalid daemon response");
});

test("daemon-response-values: a negative pid is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: -5, uptime: 5 })), "Invalid daemon response");
});

test("daemon-response-values: a zero pid is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: 0, uptime: 5 })), "Invalid daemon response");
});

test("daemon-response-values: an unsafe pid is refused by name, not silently rounded", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: 9007199254740993, uptime: 5 })), "Invalid daemon response");
});

test("daemon-response-values: a fractional uptime is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: 123, uptime: 5.5 })), "Invalid daemon response");
});

test("daemon-response-values: a negative uptime is refused by name", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: 123, uptime: -5 })), "Invalid daemon response");
});

test("daemon-response-values: an unsafe uptime is refused by name, not silently rounded", async () => {
  assert.equal(await rejected(JSON.stringify({ ok: true, pid: 123, uptime: 9007199254740993 })), "Invalid daemon response");
});

test("daemon-response-values: the refusal carries no reply bytes", async () => {
  const message = await rejected(JSON.stringify({ ok: true, pid: 123.5, uptime: 5 }));
  assert.equal(message, "Invalid daemon response");
  assert.equal(message.includes("123.5"), false);
});

test("daemon-response-values: a good ping reply resolves exactly as carried", async () => {
  const reply = await resolved(JSON.stringify({ ok: true, pid: 123, instance: "abc", uptime: 5, version: "0.3.0" }));
  assert.deepEqual(reply, { ok: true, pid: 123, instance: "abc", uptime: 5, version: "0.3.0" });
});

test("daemon-response-values: a zero uptime resolves exactly as carried", async () => {
  const reply = await resolved(JSON.stringify({ ok: true, pid: 123, uptime: 0 }));
  assert.deepEqual(reply, { ok: true, pid: 123, uptime: 0 });
});

test("daemon-response-values: a good stop reply (ok + pid only) resolves exactly as carried", async () => {
  const reply = await resolved(JSON.stringify({ ok: true, pid: 123 }));
  assert.deepEqual(reply, { ok: true, pid: 123 });
});

test("daemon-response-values: an ok:false refusal resolves exactly as carried", async () => {
  const reply = await resolved(JSON.stringify({ ok: false, error: "Unauthorized" }));
  assert.deepEqual(reply, { ok: false, error: "Unauthorized" });
});
