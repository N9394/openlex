"use strict";
/**
 * Regression: local-API input boundary fails closed on malformed/oversized bodies.
 *
 * Pins the declared readBody limit + fail-closed responses (server.js readBody):
 *   - malformed JSON body -> 400 invalid JSON (err.status=400)
 *   - oversized body -> 413 body too large (err.status=413), body not parsed
 *   - declared default limit is 5 MB (configurable per route)
 *
 * Static checks + small runtime harness with node:http loopback only.
 * No network, no new deps.
 *
 *   /opt/node22/bin/node --test sidecar/test/request_guard_limits_regression.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const net = require("node:net");

const SERVER_SRC = path.join(__dirname, "..", "src", "server.js");
const src = fs.readFileSync(SERVER_SRC, "utf8");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

function request({ port, method, pathname, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          "Sec-Fetch-Site": "same-origin",
          ...(headers || {}),
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(data); } catch { /* non-json */ }
          resolve({ status: res.statusCode, headers: res.headers, data, json });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function waitForHealth(port, child, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${child.exitCode}`);
    try {
      const r = await request({ port, method: "GET", pathname: "/health" });
      if (r.status === 200 && r.json && r.json.ok === true) return r;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("server did not become healthy in time");
}

test("static: readBody declares default limit and fail-closed 400/413 errors", () => {
  // Declared default body-size limit (5 MB).
  assert.match(src, /function readBody\(req,\s*limitMb\s*=\s*5\)/);
  // Oversize: explicit 413 status, pauses request (does not destroy before response).
  assert.match(src, /if \(size > limitMb \* 1024 \* 1024\) \{ const e = new Error\('body too large'\); e\.status = 413; reject\(e\); req\.pause\(\) \}/);
  // Malformed JSON: explicit 400 status.
  assert.match(src, /catch \{ const e = new Error\('invalid JSON'\); e\.status = 400; reject\(e\) \}/);
  // Top-level handler preserves err.status (so 413/400 are not collapsed to 500).
  // 5xx: constant message (no leak) + server-side log; <500: safeErrMessage (no raw leak).
  assert.match(src, /const status = err\.status \|\| 500/);
  assert.match(src, /if \(status >= 500\) console\.error\('\[server\] unhandled:'/);
  assert.match(src, /sendJson\(res, status, \{ error: status >= 500 \? 'internal error' : safeErrMessage\(err\) \}\)/);
});

test("runtime (loopback): malformed JSON -> 400, oversized body -> 413, valid small body accepted", async (t) => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(require("os").tmpdir(), "openlex-rg-"));
  const child = spawn(process.execPath, [SERVER_SRC], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_DATA_DIR: dataDir,
      LEXVAULT_SIDECAR_CERT: path.join(dataDir, "no-cert.pem"),
      LEXVAULT_SIDECAR_KEY: path.join(dataDir, "no-key.pem"),
      LEXVAULT_LLM_URL_STRICT: "1",
      OPENLEX_TRUSTED_ORIGINS: "",
      NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { out += d.toString(); });
  t.after(() => {
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
  });

  await waitForHealth(port, child);

  // Control: valid small JSON body reaches handler (session clear returns 200).
  const ok = await request({
    port,
    method: "POST",
    pathname: "/api/session/clear",
    headers: { "Content-Type": "application/json", "Content-Length": "2" },
    body: "{}",
  });
  assert.equal(ok.status, 200, `control valid JSON should be accepted, got ${ok.status}: ${ok.data}`);
  assert.equal(ok.json && ok.json.ok, true);

  // Case 1 (malformed JSON): invalid JSON body must fail closed as 400.
  const malformed = await request({
    port,
    method: "POST",
    pathname: "/api/session/clear",
    headers: { "Content-Type": "application/json" },
    body: "{not json",
  });
  assert.equal(malformed.status, 400, `malformed JSON must return 400, got ${malformed.status}: ${malformed.data}`);
  assert.equal(malformed.json && malformed.json.error, "invalid JSON");

  // Case 2 (oversized body): > default 5MB limit must fail closed as 413 before parse.
  const oversize = "A".repeat((5 * 1024 * 1024) + 128);
  const tooBig = await request({
    port,
    method: "POST",
    pathname: "/api/session/clear",
    headers: { "Content-Type": "application/json" },
    body: oversize,
  });
  assert.equal(tooBig.status, 413, `oversized body must return 413, got ${tooBig.status}: ${tooBig.data}`);
  assert.equal(tooBig.json && tooBig.json.error, "body too large");

  // Case 3 (declared limit boundary evidence): a body just under 5MB is not rejected as too large.
  // It is malformed (not JSON) so it should fail as 400 invalid JSON, NOT 413.
  const justUnder = "B".repeat((5 * 1024 * 1024) - 16);
  const under = await request({
    port,
    method: "POST",
    pathname: "/api/session/clear",
    headers: { "Content-Type": "text/plain" },
    body: justUnder,
  });
  assert.equal(under.status, 400, `under-limit malformed body should be 400 (parsed, not size-rejected), got ${under.status}: ${under.data}`);
  assert.equal(under.json && under.json.error, "invalid JSON");

  // Sanity: server still healthy after bad inputs.
  const health = await request({ port, method: "GET", pathname: "/health" });
  assert.equal(health.status, 200);
  assert.equal(health.json && health.json.ok, true);

  // Keep out for debugging on failure (node:test captures stdout/stderr via assert messages only).
  assert.ok(out.length >= 0);
});
