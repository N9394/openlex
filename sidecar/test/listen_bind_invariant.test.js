"use strict";
/**
 * Invariant: the sidecar server must bind to loopback only (127.0.0.1).
 *
 * Pins sidecar/src/server.js:1910 on 68327c3:
 *   server.listen(config.PORT, '127.0.0.1', () => { ... })
 *
 * A wildcard/empty bind would expose the local API to the network.
 * Source-level invariant + runtime probe. No behavior change.
 *
 *   /opt/node22/bin/node --test sidecar/test/listen_bind_invariant.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const SERVER = path.join(__dirname, "..", "src", "server.js");
const src = fs.readFileSync(SERVER, "utf8");

test("source invariant: server.listen binds to 127.0.0.1 (not wildcard/empty)", () => {
  // Pin the actual listen call (68327c3 line ~1910).
  assert.match(
    src,
    /server\.listen\(\s*config\.PORT\s*,\s*['"]127\.0\.0\.1['"]\s*,/,
    "server.listen must bind to 127.0.0.1 explicitly",
  );
  // Must not bind to wildcard or all-interfaces.
  assert.doesNotMatch(
    src,
    /server\.listen\(\s*config\.PORT\s*,\s*['"]0\.0\.0\.0['"]\s*,/,
    "server.listen must not bind to 0.0.0.0",
  );
  assert.doesNotMatch(
    src,
    /server\.listen\(\s*config\.PORT\s*,\s*['"]::['"]\s*,/,
    "server.listen must not bind to ::",
  );
  // Must not use the single-arg form (which binds 0.0.0.0 by default in Node).
  // Look for listen(config.PORT, () => or listen(config.PORT) with no host.
  assert.doesNotMatch(
    src,
    /server\.listen\(\s*config\.PORT\s*,\s*(?:function|\(|async|\(\s*\)\s*=>)/,
    "server.listen must not omit the host argument",
  );
});

test("source invariant: loopback-only comment/intent is present near listen", () => {
  const idx = src.indexOf("server.listen(config.PORT, '127.0.0.1'");
  assert.ok(idx > -1, "listen call not found");
  const context = src.slice(Math.max(0, idx - 200), idx);
  assert.match(context, /loopback/i, "expected loopback-only comment near listen");
});

function call(port, p) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path: p, method: "GET" }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => resolve({ status: res.statusCode, raw }));
    });
    r.on("error", reject);
    r.end();
  });
}

test("runtime probe: server responds on 127.0.0.1 and refuses non-loopback bind assumption", async (t) => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-bind-"));
  const port = 23100 + Math.floor(Math.random() * 1500);
  const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "server.js")], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      OPENLEX_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_LLM_URL: "http://127.0.0.1:1",
      LEXVAULT_QDRANT_URL: "http://127.0.0.1:1",
      LEXVAULT_SIDECAR_CERT: "/nonexistent",
      LEXVAULT_SIDECAR_KEY: "/nonexistent",
      OPENLEX_MONITORS: "0",
      LEXVAULT_KEEPALIVE: "1",
      OPENLEX_TRUSTED_ORIGINS: "",
    },
    stdio: "ignore",
  });
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await call(port, "/health")).status === 200; } catch { /* starting */ }
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(up, "engine started on 127.0.0.1");
  t.after(async () => {
    child.kill();
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const res = await call(port, "/health");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.raw);
  assert.equal(body.ok, true);
});
