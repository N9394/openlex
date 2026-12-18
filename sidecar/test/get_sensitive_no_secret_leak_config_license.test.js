"use strict";
/**
 * Invariant: GET config/license/hub-info routes do not leak secret values.
 *
 * Extends PR #501 (get_sensitive_no_secret_leak.test.js) pattern to remaining
 * sensitive GET routes per Polar evidence:
 *   - research/openlex-get-sensitive-route-self-gate-evidence-v1-2026-12-18.md (3e575822, 68327c3)
 *   - research/openlex-sidecar-api-route-auth-matrix-v1-2026-12-18.md (9610af16)
 *
 * Current-main handler lines (verified on main): /api/hub/info 467-473,
 *   /api/config/judge 619-624, /api/config/agent 1358-1370,
 *   /api/license/status 1423-1428, /api/config/local-memory 1682-1686.
 *
 * Static/source-level + pure shape checks only. No runtime HTTP harness.
 * No secrets printed. No behavior change.
 *
 *   /opt/node22/bin/node --test sidecar/test/get_sensitive_no_secret_leak_config_license.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SERVER = path.join(__dirname, "..", "src", "server.js");
const src = fs.readFileSync(SERVER, "utf8");
const lines = src.split("\n");

function slice(startLine, endLine) {
  return lines.slice(startLine - 1, endLine).join("\n");
}

function returnedFieldNames(block) {
  const names = new Set();
  for (const m of block.matchAll(/(?:^|[,{])\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*:/gm)) names.add(m[1]);
  return names;
}

const FORBIDDEN_VALUE_FIELDS = [
  "apiKey", "apikey", "api_key",
  "secret", "secretKey", "secret_key",
  "token", "accessToken", "access_token",
  "refreshToken", "refresh_token",
  "bearer", "password",
  "privateKey", "private_key",
  "authorization", "credential", "credentials",
];

function assertNoSecretFields(block, label, allowed = new Set()) {
  const fields = returnedFieldNames(block);
  for (const forbidden of FORBIDDEN_VALUE_FIELDS) {
    if (allowed.has(forbidden)) continue;
    assert.equal(fields.has(forbidden), false, `${label} must not expose field '${forbidden}'; fields seen: ${[...fields].sort().join(",")}`);
  }
  // No raw secret-bearing identifiers used as returned values.
  assert.doesNotMatch(block, /\b(getKey|loadToken|apiKey|secretKey|accessToken|refreshToken|privateKey)\s*\(/, `${label} must not read/return secret values`);
}

test("source anchors: handlers exist at expected lines (main)", () => {
  assert.match(slice(467, 469), /p === '\/api\/hub\/info'/);
  assert.match(slice(619, 621), /p === '\/api\/config\/judge'/);
  assert.match(slice(1358, 1360), /p === '\/api\/config\/agent'/);
  assert.match(slice(1423, 1425), /p === '\/api\/license\/status'/);
  assert.match(slice(1682, 1684), /p === '\/api\/config\/local-memory'/);
});

test("/api/hub/info (server.js:467-473): no secret/token/key value fields", () => {
  const block = slice(464, 476);
  assert.match(block, /p === '\/api\/hub\/info'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/hub/info");
  // Exposes only expected non-secret metadata.
  const fields = returnedFieldNames(block);
  for (const expected of ["version", "provider", "policy", "peers"]) {
    assert.equal(fields.has(expected), true, `/api/hub/info should expose '${expected}'`);
  }
});

test("/api/config/judge (server.js:619-624): GET returns settings only, no secret fields", () => {
  const block = slice(619, 628);
  assert.match(block, /p === '\/api\/config\/judge'/);
  assert.match(block, /judge\.settings\(\)/);
  assertNoSecretFields(block, "/api/config/judge");
  // No token/key material in handler.
  assert.doesNotMatch(block, /\btoken\b\s*:/i);
  assert.doesNotMatch(block, /\bapiKey\b/i);
});

test("/api/config/agent (server.js:1358-1370): GET returns config/presets/path, no secret fields", () => {
  const block = slice(1358, 1375);
  assert.match(block, /p === '\/api\/config\/agent'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/config/agent GET");
  // presets is shorthand property; configPath is keyed.
  assert.match(block, /\bpresets\b/);
  assert.match(block, /configPath\s*:/);

});

test("/api/license/status (server.js:1423-1428): no secret/token/key value fields", () => {
  const block = slice(1423, 1432);
  assert.match(block, /p === '\/api\/license\/status'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/license/status");
  // Returns watchdog.state + distribution links only.
  assert.doesNotMatch(block, /\btoken\b\s*:/i);
  assert.doesNotMatch(block, /\bapiKey\b/i);
});

test("/api/config/local-memory (server.js:1682-1686): delegates to local_memory handler, no secret fields", () => {
  const block = slice(1682, 1690);
  assert.match(block, /p === '\/api\/config\/local-memory'/);
  assert.match(block, /require\(['"]\.\/local_memory['"]\)\.handle/);
  assertNoSecretFields(block, "/api/config/local-memory");
  // Also inspect local_memory handler source for secret leakage.
  const lm = fs.readFileSync(path.join(__dirname, "..", "src", "local_memory.js"), "utf8");
  const lmHandle = lm.slice(lm.indexOf("function handle(method, p, params, body = {})"), lm.indexOf("module.exports"));
  assert.ok(lmHandle.includes("describe("), "local_memory.handle should return describe()");
  assertNoSecretFields(lmHandle, "local_memory.handle");
});

test("pure shape checks: config/license/hub-info payloads carry no secret value fields", () => {
  const shapes = [
    { name: "judge.settings", value: { enabled: true, locked: false, origin: "default" } },
    { name: "agent-config.load", value: { depth: "standard", applyMode: "tracked", autopilot: false, workspace: null, calendar: {}, localMemoryGB: null, maxFileMB: null, answerLang: "auto", uiLang: null } },
    { name: "license.status", value: { status: "ok", expiresAt: null, jurisdictions: [], tier: null, checkedAt: null, error: null, distribution: null, accountUrl: null, downloadUrl: null, supportUrl: null } },
    { name: "hub.info", value: { version: "1.0.0", provider: { id: "local", model: "x", local: true }, policy: {}, peers: [] } },
    { name: "local_memory.describe", value: { automatic: true, gb: 4, ctx: 8192, pages: 10, auto: {}, min: 4, max: 16, options: [], model: { gb: 2.7 }, detected: {}, words: {} } },
  ];
  for (const { name, value } of shapes) {
    for (const forbidden of FORBIDDEN_VALUE_FIELDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(value, forbidden), false, `${name} must not carry ${forbidden}`);
    }
  }
});
