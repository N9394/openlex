"use strict";
/**
 * Invariant: global POST /api/* gate requires pane request or hub token.
 *
 * Pins sidecar/src/server.js:405-407 (current main):
 *   if (req.method === 'POST' && p.startsWith('/api/') && !isPaneRequest(req) && !hub.tokenOk(req)) {
 *     return sendJson(res, 401, { error: 'hub token required' })
 *   }
 *
 * Source-level + runtime probe. No behavior change, no new deps.
 *
 *   /opt/node22/bin/node --test sidecar/test/post_api_hub_gate_invariant.test.js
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

test("source invariant: global POST /api/* requires pane-or-hub-token (401)", () => {
  // The gate must exist before routing.
  assert.match(
    src,
    /if\s*\(\s*req\.method\s*===\s*'POST'\s*&&\s*p\.startsWith\('\/api\/'\)\s*&&\s*!isPaneRequest\(req\)\s*&&\s*!hub\.tokenOk\(req\)\s*\)\s*\{\s*return sendJson\(res,\s*401,\s*\{\s*error:\s*'hub token required'\s*\}\s*\)\s*\}/,
    "global POST /api/* hub-token gate missing or changed",
  );
  // isPaneRequest must require Origin + trusted origin + same-origin/same-site.
  assert.match(src, /const isPaneRequest = \(req\) => \{/);
  assert.match(src, /requestGuard\.originOk\(req\.headers\.origin,\s*config\.PORT,\s*TRUSTED_ORIGINS\)/);
  assert.match(src, /site === 'same-origin' \|\| site === 'same-site'/);
});

test("source invariant: gate is before route dispatch (defense in depth)", () => {
  const gateIdx = src.indexOf("if (req.method === 'POST' && p.startsWith('/api/') && !isPaneRequest(req) && !hub.tokenOk(req))");
  const routerTryIdx = src.indexOf("try {", gateIdx);
  const staticIdx = src.indexOf("// Static add-in assets", gateIdx);
  assert.ok(gateIdx > -1, "gate not found");
  assert.ok(staticIdx > -1, "static handler marker not found");
  assert.ok(gateIdx < staticIdx, "gate must come before static/route handling");
  // gate should be just before try block
  assert.ok(routerTryIdx > -1 && routerTryIdx > gateIdx && routerTryIdx - gateIdx < 200, "gate should be immediately before route try block");
});

function request(port, method, p, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const b = body == null ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({
      host: "127.0.0.1",
      port,
      path: p,
      method,
      headers: { ...(b ? { "Content-Type": "application/json", "Content-Length": b.length } : {}), ...headers },
    }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => resolve({ status: res.statusCode, raw, headers: res.headers }));
    });
    r.on("error", reject);
    if (b) r.write(b);
    r.end();
  });
}

test("runtime: unauthenticated POST /api/* is 401; GET /health stays 200", async (t) => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-postgate-"));
  const port = 24100 + Math.floor(Math.random() * 1500);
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
    try { up = (await request(port, "GET", "/health")).status === 200; } catch { /* starting */ }
    if (!up) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(up, "engine started");
  t.after(async () => {
    child.kill();
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  // Control: GET health is open.
  const health = await request(port, "GET", "/health");
  assert.equal(health.status, 200);

  // Unauthenticated POST to a hub route => 401 from global gate.
  const hubPost = await request(port, "POST", "/api/hub/events", {}, { type: "x", data: {} });
  assert.equal(hubPost.status, 401);
  assert.match(hubPost.raw, /hub token required/);

  // Unauthenticated POST to a non-hub API route => also 401 (global gate, before routing).
  const otherPost = await request(port, "POST", "/api/nonexistent", {}, { foo: 1 });
  assert.equal(otherPost.status, 401);
  assert.match(otherPost.raw, /hub token required/);

  // Wrong bearer token => 401.
  const wrongToken = await request(port, "POST", "/api/hub/events", { Authorization: "Bearer wrong" }, { type: "x", data: {} });
  assert.equal(wrongToken.status, 401);

  // GET /api/status remains reachable without hub token (gate is POST-only).
  const status = await request(port, "GET", "/api/status");
  assert.notEqual(status.status, 401, "GET must not be blocked by POST gate");
});
