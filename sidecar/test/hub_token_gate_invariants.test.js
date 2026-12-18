"use strict";
/**
 * Hub-token gate invariants (sidecar local API boundary).
 *
 * Pins the global POST /api/* gate and the hub namespace gate:
 *   - server.js:398-407 — POST /api/* requires hub token unless isPaneRequest
 *   - server.js:463-466 — /api/hub/* requires pane same-origin or hub.tokenOk
 *   - hub.js:48-53      — tokenOk uses timing-safe Bearer compare
 *   - server.js:179-186 — isPaneRequest = Origin present + originOk + same-origin/same-site
 *
 * Evidence: research/openlex-local-api-listener-evidence-v1-2026-12-18.md (F2/F6),
 * research/openlex-sidecar-api-route-auth-matrix-v1-2026-12-18.md (A5),
 * correction: global POST gate exists at server.js:405-407 (not hub-only).
 *
 * Run: node --test sidecar/test/hub_token_gate_invariants.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const requestGuard = require("../src/request_guard");

const PORT = 18001;

function makeReq(method, urlPath, headers = {}) {
  return { method, url: urlPath, headers };
}

// Mirrors server.js:179-186 isPaneRequest (pinned by static test below).
function isPaneRequest(req, port = PORT, trusted = new Set()) {
  const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  return !!req.headers.origin && requestGuard.originOk(req.headers.origin, port, trusted) && (site === "same-origin" || site === "same-site");
}

test("server.js:398-407 source: global POST /api/* gate requires hub token unless pane", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  const gate = "if (req.method === 'POST' && p.startsWith('/api/') && !isPaneRequest(req) && !hub.tokenOk(req)) {";
  const deny = "return sendJson(res, 401, { error: 'hub token required' })";
  const gateIdx = src.indexOf(gate);
  const denyIdx = src.indexOf(deny, gateIdx);
  assert.ok(gateIdx > -1, "global POST /api/* hub-token gate present (server.js ~405)");
  assert.ok(denyIdx > gateIdx && denyIdx - gateIdx < 120, "gate returns 401 hub token required");
  // gate must come after request_guard check and before routing/handler body
  const requestGuardIdx = src.indexOf("const gate = requestGuard.check(req,");
  const tryIdx = src.indexOf("try {", denyIdx);
  assert.ok(requestGuardIdx > -1 && requestGuardIdx < gateIdx, "request_guard runs before POST hub-token gate");
  assert.ok(tryIdx > denyIdx, "route handling comes after POST hub-token gate");
});

test("server.js:463-466 source: hub namespace gate requires pane or hub token", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  const ns = "if (p.startsWith('/api/hub/')) {";
  const paneLine = "const pane = isPaneRequest(req) || (req.method === 'GET' && String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'same-origin')";
  const deny = "if (!pane && !hub.tokenOk(req)) return sendJson(res, 401, { error: 'hub token required' })";
  const nsIdx = src.indexOf(ns);
  const paneIdx = src.indexOf(paneLine, nsIdx);
  const denyIdx = src.indexOf(deny, nsIdx);
  assert.ok(nsIdx > -1, "hub namespace block present");
  assert.ok(paneIdx > nsIdx, "pane recognition present (server.js ~464)");
  assert.ok(denyIdx > paneIdx, "hub gate denies non-pane without token (server.js ~465)");
});

test("server.js:179-186 source: isPaneRequest pins Origin + originOk + same-origin/same-site", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  assert.match(src, /const isPaneRequest = \(req\) => \{/);
  assert.match(src, /requestGuard\.originOk\(req\.headers\.origin,\s*config\.PORT,\s*TRUSTED_ORIGINS\)/);
  assert.match(src, /site === 'same-origin' \|\| site === 'same-site'/);
});

test("hub.js:48-53 source: tokenOk uses timing-safe Bearer compare", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "hub.js"), "utf8");
  const fnIdx = src.indexOf("function tokenOk(req) {");
  const bearerIdx = src.indexOf("startsWith('Bearer ')", fnIdx);
  const tsIdx = src.indexOf("crypto.timingSafeEqual(given, want)", fnIdx);
  assert.ok(fnIdx > -1, "tokenOk present (hub.js ~48)");
  assert.ok(bearerIdx > fnIdx, "checks Bearer prefix");
  assert.ok(tsIdx > bearerIdx, "uses timingSafeEqual");
});

test("isPaneRequest (server.js:179-186 policy): pane same-origin allowed, forged/missing origin denied", () => {
  const trusted = new Set();
  // real pane: same-origin Origin + sec-fetch-site same-origin
  assert.equal(isPaneRequest(makeReq("POST", "/api/chat", {
    origin: "http://127.0.0.1:18001",
    "sec-fetch-site": "same-origin",
  }), PORT, trusted), true);

  // trusted dev origin with same-site
  assert.equal(isPaneRequest(makeReq("POST", "/api/chat", {
    origin: "http://localhost:5173",
    "sec-fetch-site": "same-site",
  }), PORT, new Set(["http://localhost:5173"])), true);

  // missing origin -> not a pane request
  assert.equal(isPaneRequest(makeReq("POST", "/api/chat", {
    "sec-fetch-site": "same-origin",
  }), PORT, trusted), false);

  // foreign origin -> not a pane request
  assert.equal(isPaneRequest(makeReq("POST", "/api/chat", {
    origin: "https://evil.example",
    "sec-fetch-site": "cross-site",
  }), PORT, trusted), false);

  // origin ok but sec-fetch-site missing/wrong -> not a pane request
  assert.equal(isPaneRequest(makeReq("POST", "/api/chat", {
    origin: "http://127.0.0.1:18001",
    "sec-fetch-site": "cross-site",
  }), PORT, trusted), false);
});

test("hub.tokenOk (hub.js:48-53): accepts valid token, rejects missing/wrong token", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-hub-"));
  const script = `
    const fs = require('fs');
    const path = require('path');
    process.env.LEXVAULT_DATA_DIR = ${JSON.stringify(tmp)};
    // ensure clean module load
    const hub = require(${JSON.stringify(path.join(__dirname, "..", "src", "hub.js"))});
    const token = hub.ensureToken();
    const ok = (h) => hub.tokenOk({ headers: h });
    const results = {
      tokenLen: token.length,
      valid: ok({ authorization: 'Bearer ' + token }),
      missing: ok({}),
      wrong: ok({ authorization: 'Bearer ' + '0'.repeat(64) }),
      malformed: ok({ authorization: 'Basic abc' }),
    };
    console.log(JSON.stringify(results));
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

test("server.js:398-407 gate ordering: unauth POST blocked before handler; valid token/pane/GET pass gate", async () => {
  // Functional harness mirroring server.js ordering: request_guard -> CORS -> POST hub-token gate -> handler.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-hub-gate-"));
  // Pre-create a known hub token for the "valid token passes" case.
  const runDir = path.join(tmp, "run");
  fs.mkdirSync(runDir, { recursive: true });
  const token = "a".repeat(64);
  fs.writeFileSync(path.join(runDir, "hub.token"), token, { mode: 0o600 });

  // Load hub.tokenOk in a subprocess-like isolated way via a small inline check
  // by using the real compare logic (mirrors hub.js:48-53) with the known token.
  function tokenOk(req) {
    const h = String((req.headers || {}).authorization || "");
    if (!h.startsWith("Bearer ")) return false;
    const given = Buffer.from(h.slice(7).trim());
    const want = Buffer.from(token);
    return given.length === want.length && require("node:crypto").timingSafeEqual(given, want);
  }

  let mutatingHandlerCalled = 0;
  const server = http.createServer((r, res) => {
    const url = new URL(r.url, "http://localhost");
    const p = url.pathname;
    // request_guard (already pinned elsewhere) - allow loopback host for this harness
    const gate = requestGuard.check(r, { port: PORT, trusted: new Set(), isStatic: () => false });
    if (!gate.ok) {
      res.writeHead(gate.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: gate.error }));
    }
    if (r.headers.origin) res.setHeader("Access-Control-Allow-Origin", r.headers.origin);
    res.setHeader("Vary", "Origin");
    // global POST /api/* hub-token gate (server.js:405-407)
    if (r.method === "POST" && p.startsWith("/api/") && !isPaneRequest(r, PORT, new Set()) && !tokenOk(r)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "hub token required" }));
    }
    // mutating handler
    if (r.method === "POST") mutatingHandlerCalled++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const p = server.address().port;
  try {
    const doReq = (method, pathName, headers) => new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port: p, method, path: pathName, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, (res) => {
        let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
      });
      r.on("error", reject);
      r.end(method === "POST" ? "{}" : undefined);
    });

    // unauth POST /api/* (local program, no token) -> 401, handler not called
    const unauth = await doReq("POST", "/api/config/token", { "Content-Type": "application/json" });
    assert.equal(unauth.status, 401);
    assert.deepEqual(JSON.parse(unauth.body), { error: "hub token required" });
    assert.equal(mutatingHandlerCalled, 0);

    // wrong token -> 401
    const wrong = await doReq("POST", "/api/config/token", { "Content-Type": "application/json", Authorization: "Bearer " + "b".repeat(64) });
    assert.equal(wrong.status, 401);
    assert.equal(mutatingHandlerCalled, 0);

    // valid hub token -> passes gate, handler called
    const valid = await doReq("POST", "/api/config/token", { "Content-Type": "application/json", Authorization: "Bearer " + token });
    assert.equal(valid.status, 200);
    assert.equal(mutatingHandlerCalled, 1);

    // pane request (same-origin + sec-fetch-site) -> passes gate without token
    const pane = await doReq("POST", "/api/chat", {
      "Content-Type": "application/json",
      Origin: `http://127.0.0.1:${PORT}`,
      "Sec-Fetch-Site": "same-origin",
    });
    assert.equal(pane.status, 200);
    assert.equal(mutatingHandlerCalled, 2);

    // GET /api/status without token -> allowed (read path, no POST gate)
    const getStatus = await doReq("GET", "/api/status", {});
    assert.equal(getStatus.status, 200);
    assert.equal(mutatingHandlerCalled, 2); // GET did not increment
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("server.js:463-466 hub namespace: non-pane unauth POST /api/hub/events blocked; valid token passes", async () => {
  // Focused harness for the hub namespace gate (mirrors server.js:463-466).
  const token = "c".repeat(64);
  function tokenOk(req) {
    const h = String((req.headers || {}).authorization || "");
    if (!h.startsWith("Bearer ")) return false;
    const given = Buffer.from(h.slice(7).trim());
    const want = Buffer.from(token);
    return given.length === want.length && require("node:crypto").timingSafeEqual(given, want);
  }
  let hubHandlerCalled = 0;
  const server = http.createServer((r, res) => {
    const url = new URL(r.url, "http://localhost");
    const p = url.pathname;
    const gate = requestGuard.check(r, { port: PORT, trusted: new Set(), isStatic: () => false });
    if (!gate.ok) { res.writeHead(gate.status); return res.end(JSON.stringify({ error: gate.error })); }
    // global POST gate (would also catch, but hub has its own gate too)
    if (r.method === "POST" && p.startsWith("/api/") && !isPaneRequest(r, PORT, new Set()) && !tokenOk(r)) {
      res.writeHead(401, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "hub token required" }));
    }
    if (p.startsWith("/api/hub/")) {
      const pane = isPaneRequest(r, PORT, new Set()) || (r.method === "GET" && String(r.headers["sec-fetch-site"] || "").toLowerCase() === "same-origin");
      if (!pane && !tokenOk(r)) { res.writeHead(401, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "hub token required" })); }
      hubHandlerCalled++;
      res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ ok: true }));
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
      r.on("error", reject); r.end(method === "POST" ? "{}" : undefined);
    });

    const noAuth = await doReq("POST", "/api/hub/events", { "Content-Type": "application/json" });
    assert.equal(noAuth.status, 401);
    assert.equal(hubHandlerCalled, 0);

    const valid = await doReq("POST", "/api/hub/events", { "Content-Type": "application/json", Authorization: "Bearer " + token });
    assert.equal(valid.status, 200);
    assert.equal(hubHandlerCalled, 1);

    // GET hub events with same-origin sec-fetch-site (pane EventSource case, server.js:464)
    const paneGet = await doReq("GET", "/api/hub/events", { "Sec-Fetch-Site": "same-origin" });
    assert.equal(paneGet.status, 200);
    assert.equal(hubHandlerCalled, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
