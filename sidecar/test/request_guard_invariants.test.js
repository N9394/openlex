"use strict";
/**
 * Request-guard invariants (sidecar local API boundary).
 *
 * Pins the request_guard.js decision matrix and the server.js ordering
 * invariant: the guard runs before routing and before CORS headers are
 * set, so rejected requests never reach mutating handlers and never get
 * CORS reflection.
 *
 * Evidence: research/openlex-local-api-listener-evidence-v1-2026-12-18.md
 * (F1/F2/F4), research/openlex-sidecar-api-route-auth-matrix-v1-2026-12-18.md.
 * Code: sidecar/src/request_guard.js (hostOk/originOk/check, lines 31-73)
 *       sidecar/src/server.js (gate before CORS/routing, lines 373-390).
 *
 * Run: node --test sidecar/test/request_guard_invariants.test.js
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const guard = require("../src/request_guard");

const PORT = 18001; // config default (sidecar/src/config.js:51-53)

function req(headers, method = "GET", url = "/api/status") {
  return { headers, method, url };
}

test("request_guard.js:53-60 wrong host rejected (DNS rebinding / wrong port)", () => {
  // loopback name but wrong port -> 421
  const wrongPort = guard.check(req({ host: "127.0.0.1:9999" }), { port: PORT });
  assert.deepEqual(wrongPort, { ok: false, status: 421, error: "wrong host" });

  // foreign host name -> 421
  const foreignHost = guard.check(req({ host: "evil.example.com:18001" }), { port: PORT });
  assert.deepEqual(foreignHost, { ok: false, status: 421, error: "wrong host" });

  // missing host -> 421
  const missing = guard.check(req({}), { port: PORT });
  assert.deepEqual(missing, { ok: false, status: 421, error: "wrong host" });
});

test("request_guard.js:61-64 foreign Origin rejected (no CORS for strangers)", () => {
  const r = guard.check(
    req({ host: "127.0.0.1:18001", origin: "https://evil.example" }),
    { port: PORT },
  );
  assert.deepEqual(r, { ok: false, status: 403, error: "forbidden origin" });
});

test("request_guard.js:65-71 cross-site Sec-Fetch-Site rejected (no Origin)", () => {
  const r = guard.check(
    req({ host: "127.0.0.1:18001", "sec-fetch-site": "cross-site" }),
    { port: PORT, isStatic: () => false },
  );
  assert.deepEqual(r, { ok: false, status: 403, error: "cross-site request refused" });
});

test("request_guard.js:65-71 same-site/no-origin handled per current policy: non-pane refused, local no-origin no-site allowed", () => {
  // same-site, no Origin, not a static pane file -> refused (current policy)
  const sameSiteNoOrigin = guard.check(
    req({ host: "127.0.0.1:18001", "sec-fetch-site": "same-site" }),
    { port: PORT, isStatic: () => false },
  );
  assert.deepEqual(sameSiteNoOrigin, { ok: false, status: 403, error: "cross-site request refused" });

  // no Origin, no Sec-Fetch-Site -> allowed (local program: terminal/CLI/desktop main process)
  const localProgram = guard.check(
    req({ host: "127.0.0.1:18001" }),
    { port: PORT, isStatic: () => false },
  );
  assert.deepEqual(localProgram, { ok: true });
});

test("request_guard.js:31-50 trusted Origin / same-origin pane path allowed", () => {
  // trusted explicit origin
  const trusted = guard.check(
    req({ host: "127.0.0.1:18001", origin: "http://localhost:5173" }),
    { port: PORT, trusted: new Set(["http://localhost:5173"]) },
  );
  assert.deepEqual(trusted, { ok: true });

  // same-origin pane (engine's own origin on same port)
  const paneOrigin = guard.check(
    req({ host: "127.0.0.1:18001", origin: "http://127.0.0.1:18001" }),
    { port: PORT, trusted: new Set() },
  );
  assert.deepEqual(paneOrigin, { ok: true });

  // pane static file: cross-site browser context, GET, no Origin, isStatic true -> allowed
  const paneStatic = guard.check(
    req({ host: "127.0.0.1:18001", "sec-fetch-site": "cross-site" }, "GET", "/pane.html"),
    { port: PORT, isStatic: () => true },
  );
  assert.deepEqual(paneStatic, { ok: true });
});

test("server.js:373-390 ordering: guard rejects before CORS headers and before mutating handler", async () => {
  // Functional harness mirroring server.js handle() ordering:
  //   gate = requestGuard.check(...); if !ok -> 4xx JSON (no CORS); else set CORS; route.
  let mutatingHandlerCalled = false;
  const server = http.createServer((r, res) => {
    const gate = guard.check(r, { port: PORT, trusted: new Set(), isStatic: () => false });
    if (!gate.ok) {
      res.writeHead(gate.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: gate.error }));
    }
    // CORS only after guard passes (server.js:382-387)
    if (r.headers.origin) res.setHeader("Access-Control-Allow-Origin", r.headers.origin);
    res.setHeader("Vary", "Origin");
    // mutating handler would run here (server.js routing after line 390)
    if (r.method === "POST") mutatingHandlerCalled = true;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    // foreign origin POST (mutating) must be rejected, no CORS, handler not called
    const res = await new Promise((resolve, reject) => {
      const r = http.request({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/config/token",
        headers: {
          Host: `127.0.0.1:${PORT}`, // passes hostOk for configured PORT? no - server listens on ephemeral
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
      }, resolve);
      r.on("error", reject);
      r.end("{}");
    });
    const body = await new Promise((resolve) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(b));
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers["access-control-allow-origin"], undefined);
    assert.equal(res.headers["vary"], undefined);
    assert.deepEqual(JSON.parse(body), { error: "forbidden origin" });
    assert.equal(mutatingHandlerCalled, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("server.js:373-390 ordering (real guard): wrong-host reject has no CORS and blocks handler", async () => {
  let mutatingHandlerCalled = false;
  const server = http.createServer((r, res) => {
    const gate = guard.check(r, { port: PORT, trusted: new Set(), isStatic: () => false });
    if (!gate.ok) {
      res.writeHead(gate.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: gate.error }));
    }
    if (r.headers.origin) res.setHeader("Access-Control-Allow-Origin", r.headers.origin);
    res.setHeader("Vary", "Origin");
    if (r.method === "POST") mutatingHandlerCalled = true;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const res = await new Promise((resolve, reject) => {
      const r = http.request({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/update/apply",
        headers: {
          Host: "evil.example.com:18001", // wrong host (DNS rebinding shape)
          "Content-Type": "application/json",
        },
      }, resolve);
      r.on("error", reject);
      r.end("{}");
    });
    const body = await new Promise((resolve) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(b));
    });
    assert.equal(res.statusCode, 421);
    assert.equal(res.headers["access-control-allow-origin"], undefined);
    assert.deepEqual(JSON.parse(body), { error: "wrong host" });
    assert.equal(mutatingHandlerCalled, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("server.js:373-390 source-order invariant: gate before CORS before routing", () => {
  // Static assertion pins the ordering in server.js so a refactor cannot
  // move CORS/routing ahead of the guard without breaking this test.
  const serverSrc = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  const gateIdx = serverSrc.indexOf("const gate = requestGuard.check(req, { port: config.PORT, trusted: TRUSTED_ORIGINS, isStatic: () => isPaneFile(p) })");
  const rejectIdx = serverSrc.indexOf("if (!gate.ok) {", gateIdx);
  const corsIdx = serverSrc.indexOf("if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin)", gateIdx);
  const optionsIdx = serverSrc.indexOf("if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }", gateIdx);
  const routeIdx = serverSrc.indexOf("if (req.method === 'POST' && p.startsWith('/api/')", gateIdx);

  assert.ok(gateIdx > -1, "gate check present (server.js ~377)");
  assert.ok(rejectIdx > gateIdx, "reject on !gate.ok present (server.js ~378-381)");
  assert.ok(corsIdx > rejectIdx, "CORS set only after gate (server.js ~382)");
  assert.ok(optionsIdx > corsIdx, "OPTIONS handled after CORS/gate (server.js ~389)");
  assert.ok(routeIdx > optionsIdx, "mutating route handling after guard/CORS/OPTIONS (server.js ~390+)");
});
