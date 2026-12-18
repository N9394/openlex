"use strict";
/**
 * Hub-namespace token gate invariants (CURRENT behavior, pinned to 68327c3).
 *
 * Pins the actual hub gate as implemented on /opt/openlex@68327c3:
 *   - server.js:430-437 — /api/hub/* gate: pane = Sec-Fetch-Site === 'same-origin';
 *     if (!pane && !hub.tokenOk(req)) return 401 { error: 'hub token required' }.
 *   - hub.js:48-53 — tokenOk: Bearer + timingSafeEqual against hub.token.
 *
 * This test intentionally DOES NOT assert a global POST /api/* gate or an
 * isPaneRequest() helper, because those do NOT exist on 68327c3 (see Polar
 * correction 00710624, research/openlex-sidecar-route-auth-matrix-correction-v1-2026-12-18.md).
 *
 * Run: node --test sidecar/test/hub_token_gate_actual_68327c3.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");

const requestGuard = require("../src/request_guard");
const PORT = 18001;

test("server.js:430-437 source (68327c3): hub namespace gate is inline sec-fetch-site same-origin + hub.tokenOk", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  const ns = "if (p.startsWith('/api/hub/')) {";
  const paneLine = "const pane = req.headers['sec-fetch-site'] === 'same-origin'";
  const deny = "if (!pane && !hub.tokenOk(req)) return sendJson(res, 401, { error: 'hub token required' })";
  const nsIdx = src.indexOf(ns);
  const paneIdx = src.indexOf(paneLine, nsIdx);
  const denyIdx = src.indexOf(deny, nsIdx);
  assert.ok(nsIdx > -1, "hub namespace block present");
  assert.ok(paneIdx > nsIdx, "pane check is inline Sec-Fetch-Site === 'same-origin' (actual 68327c3)");
  assert.ok(denyIdx > paneIdx, "non-pane without hub token => 401 (server.js ~431-433)");

  // Negative assertions: these do NOT exist on 68327c3 (correction 00710624).
  assert.equal(src.includes("function isPaneRequest"), false, "isPaneRequest must not exist on 68327c3");
  assert.equal(src.includes("!isPaneRequest(req) && !hub.tokenOk(req)"), false, "global POST /api/* hub-token gate must not exist on 68327c3");
});

test("hub.js:48-53 source (68327c3): tokenOk uses timing-safe Bearer compare", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "hub.js"), "utf8");
  const fnIdx = src.indexOf("function tokenOk(req) {");
  const bearerIdx = src.indexOf("startsWith('Bearer ')", fnIdx);
  const tsIdx = src.indexOf("crypto.timingSafeEqual(given, want)", fnIdx);
  assert.ok(fnIdx > -1, "tokenOk present");
  assert.ok(bearerIdx > fnIdx, "checks Bearer prefix");
  assert.ok(tsIdx > bearerIdx, "uses timingSafeEqual");
});

test("hub.tokenOk (hub.js:48-53): accepts valid token, rejects missing/wrong/malformed (runtime)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-hub-"));
  const script = `
    const hub = require(${JSON.stringify(path.join(__dirname, "..", "src", "hub.js"))});
    const token = hub.ensureToken();
    const ok = (h) => hub.tokenOk({ headers: h });
    console.log(JSON.stringify({
      tokenLen: token.length,
      valid: ok({ authorization: 'Bearer ' + token }),
      missing: ok({}),
      wrong: ok({ authorization: 'Bearer ' + '0'.repeat(64) }),
      malformed: ok({ authorization: 'Basic abc' }),
    }));
  `;
  const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...process.env, LEXVAULT_DATA_DIR: tmp } });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const results = JSON.parse(r.stdout.trim());
  assert.equal(results.tokenLen, 64);
  assert.equal(results.valid, true);
  assert.equal(results.missing, false);
  assert.equal(results.wrong, false);
  assert.equal(results.malformed, false);
});

test("server.js:430-437 actual gate behavior (68327c3): non-pane without token denied; pane same-origin allowed; valid token allowed", async () => {
  // Functional harness mirroring the ACTUAL 68327c3 gate (not the PR #499 assumption).
  const token = "d".repeat(64);
  function tokenOk(req) {
    const h = String((req.headers || {}).authorization || "");
    if (!h.startsWith("Bearer ")) return false;
    const given = Buffer.from(h.slice(7).trim());
    const want = Buffer.from(token);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  }

  let hubHandlerCalled = 0;
  const server = http.createServer((r, res) => {
    const url = new URL(r.url, "http://localhost");
    const p = url.pathname;
    const gate = requestGuard.check(r, { port: PORT, trusted: new Set(), isStatic: () => false });
    if (!gate.ok) {
      res.writeHead(gate.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: gate.error }));
    }
    // Actual 68327c3 hub gate (server.js:430-437) — no global POST /api/* gate.
    if (p.startsWith("/api/hub/")) {
      const pane = r.headers["sec-fetch-site"] === "same-origin";
      if (!pane && !tokenOk(r)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "hub token required" }));
      }
      hubHandlerCalled++;
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true }));
    }
    // other API routes: request_guard only on 68327c3 (no hub-token gate)
    if (p.startsWith("/api/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, route: "other-api" }));
    }
    res.writeHead(404); res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const p = server.address().port;
  try {
    const doReq = (method, pathName, headers) => new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port: p, method, path: pathName, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, (res) => {
        let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b }));
      });
      r.on("error", reject);
      r.end(method === "POST" ? "{}" : undefined);
    });

    // non-pane, no token -> 401
    const noAuth = await doReq("POST", "/api/hub/events", { "Content-Type": "application/json" });
    assert.equal(noAuth.status, 401);
    assert.deepEqual(JSON.parse(noAuth.body), { error: "hub token required" });
    assert.equal(hubHandlerCalled, 0);

    // wrong token -> 401
    const wrong = await doReq("POST", "/api/hub/events", { "Content-Type": "application/json", Authorization: "Bearer " + "e".repeat(64) });
    assert.equal(wrong.status, 401);
    assert.equal(hubHandlerCalled, 0);

    // valid token -> passes
    const valid = await doReq("POST", "/api/hub/events", { "Content-Type": "application/json", Authorization: "Bearer " + token });
    assert.equal(valid.status, 200);
    assert.equal(hubHandlerCalled, 1);

    // pane (Sec-Fetch-Site: same-origin) without token -> passes (actual 68327c3 rule)
    const paneGet = await doReq("GET", "/api/hub/events", { "Sec-Fetch-Site": "same-origin" });
    assert.equal(paneGet.status, 200);
    assert.equal(hubHandlerCalled, 2);

    // non-hub POST /api/* without token -> NOT gated by hub token on 68327c3 (request_guard only)
    // This pins current behavior; it is NOT a security endorsement.
    const otherPost = await doReq("POST", "/api/web/login", { "Content-Type": "application/json" });
    assert.equal(otherPost.status, 200);
    assert.deepEqual(JSON.parse(otherPost.body).route, "other-api");
    assert.equal(hubHandlerCalled, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
