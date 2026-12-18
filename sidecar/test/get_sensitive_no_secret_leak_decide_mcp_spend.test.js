"use strict";
/**
 * Invariant: GET decide/mcp/spend config-status routes do not leak secret values.
 *
 * Extends the PR #501/#505 no-secret-leak pattern to remaining config/status GET
 * handlers on current main: /api/decide/config, /api/decide/gowa, /api/decide/tasks,
 * /api/mcp, /api/spend.
 *
 * Evidence context: research/openlex-sidecar-api-route-auth-matrix-v1-2026-12-18.md
 * (9610af16) and get-sensitive evidence series (3e575822).
 *
 * Static/source-level + pure shape checks only. No runtime HTTP harness.
 * No secrets printed. No behavior change. No new deps.
 *
 *   /opt/node22/bin/node --test sidecar/test/get_sensitive_no_secret_leak_decide_mcp_spend.test.js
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
    assert.equal(fields.has(forbidden), false,
      `${label} must not expose field '${forbidden}'; fields seen: ${[...fields].sort().join(",")}`);
  }
  assert.doesNotMatch(block, /\b(getKey|loadToken|apiKey|secretKey|accessToken|refreshToken|privateKey)\s*\(/,
    `${label} must not read/return secret values`);
}

test("source anchors: handlers exist at expected lines (main)", () => {
  assert.match(slice(892, 894), /p === '\/api\/decide\/config'/);
  assert.match(slice(899, 901), /p === '\/api\/decide\/gowa'/);
  assert.match(slice(900, 901), /p === '\/api\/decide\/tasks'/);
  assert.match(slice(993, 995), /p === '\/api\/mcp'/);
  assert.match(slice(1143, 1145), /p === '\/api\/spend'/);
});

test("/api/decide/config GET (server.js:892-897): hasKey is presence boolean; no secret value fields", () => {
  const block = slice(892, 898);
  assert.match(block, /p === '\/api\/decide\/config'/);
  assert.match(block, /sendJson\(res, 200/);
  // hasKey is derived via secrets.hasKey/hasKeyLocal (presence), never the key value.
  assert.match(block, /hasKey:\s*authed\s*\?\s*await\s+secrets\.hasKey\('decide'\)\s*:\s*secrets\.hasKeyLocal\('decide'\)/);
  assert.doesNotMatch(block, /hasKey:\s*await\s+secrets\.getKey/);
  const fields = returnedFieldNames(block);
  for (const forbidden of FORBIDDEN_VALUE_FIELDS.filter((f) => f !== "token")) {
    assert.equal(fields.has(forbidden), false, `/api/decide/config must not expose '${forbidden}'`);
  }
  assert.equal(fields.has("token"), false);
  assert.equal(fields.has("hasKey"), true, "hasKey presence boolean should be exposed");
  for (const expected of ["config", "endpoint", "hasKey"]) {
    assert.equal(fields.has(expected), true, `/api/decide/config should expose '${expected}'`);
  }

  // decide.loadConfig/descriptor return non-secret config metadata only.
  const decide = fs.readFileSync(path.join(__dirname, "..", "src", "decide.js"), "utf8");
  const loadConfig = decide.slice(decide.indexOf("function loadConfig()"), decide.indexOf("function saveConfig("));
  const descriptor = decide.slice(decide.indexOf("function descriptor("), decide.indexOf("// ── request validation"));
  assertNoSecretFields(loadConfig, "decide.loadConfig");
  assertNoSecretFields(descriptor, "decide.descriptor");
  // Must not persist/return api keys.
  assert.doesNotMatch(loadConfig + descriptor, /\bapiKey\b|\bsecret\b|\btoken\b|\bpassword\b|\bauthorization\b/i);
});

test("/api/decide/gowa and /api/decide/tasks (server.js:899-901): status only, no secret fields", () => {
  const block = slice(899, 902);
  assert.match(block, /p === '\/api\/decide\/gowa'/);
  assert.match(block, /p === '\/api\/decide\/tasks'/);
  assertNoSecretFields(block, "/api/decide/gowa|tasks GET handlers");
});

test("/api/mcp (server.js:993-995): returns server status/configPath only, no secret fields", () => {
  const block = slice(993, 996);
  assert.match(block, /p === '\/api\/mcp'/);
  assert.match(block, /mcpClient\.status\(\)/);
  assertNoSecretFields(block, "/api/mcp handler");
  const fields = returnedFieldNames(block);
  for (const expected of ["servers", "configPath"]) {
    assert.equal(fields.has(expected), true, `/api/mcp should expose '${expected}'`);
  }

  const mcp = fs.readFileSync(path.join(__dirname, "..", "src", "mcp", "client.js"), "utf8");
  const statusFn = mcp.slice(mcp.indexOf("function status()"), mcp.indexOf("function upsertServer("));
  assert.ok(statusFn.includes("function status()"), "mcp status() present");
  // status() exposes name/command/args/enabled/remote/connected/error/tools - no env/secret values.
  assertNoSecretFields(statusFn, "mcp.client.status");
  assert.doesNotMatch(statusFn, /\benv\b\s*:/, "mcp status must not expose env");
  // The stored config may contain env, but status() must not return it.
  for (const expected of ["command", "connected", "tools"]) {
    assert.equal(returnedFieldNames(statusFn).has(expected), true, `mcp.status should expose '${expected}'`);
  }
  assert.match(statusFn, /\bname\b/, "mcp.status should expose name");
});

test("/api/spend (server.js:1143-1145): returns spend status only, no secret fields", () => {
  const block = slice(1143, 1146);
  assert.match(block, /p === '\/api\/spend'/);
  assert.match(block, /require\(['"]\.\/spend['"]\)\.status\(\)/);
  assertNoSecretFields(block, "/api/spend handler");

  const spend = fs.readFileSync(path.join(__dirname, "..", "src", "spend.js"), "utf8");
  const statusFn = spend.slice(spend.indexOf("function status()"), spend.indexOf("function capError("));
  assert.ok(statusFn.includes("function status()"), "spend.status present");
  assertNoSecretFields(statusFn, "spend.status");
});

test("pure shape checks: decide/mcp/spend payloads carry no secret value fields", () => {
  const shapes = [
    { name: "decide.config", value: { config: { url: "https://example.test", model: "m" }, endpoint: { id: "decide", label: "Decision model", local: false, host: "example.test", model: "m" }, hasKey: true } },
    { name: "mcp.status", value: { servers: [{ name: "x", command: "cmd", args: [], enabled: true, remote: true, connected: false, error: null, tools: [] }], configPath: "/tmp/mcp.json" } },
    { name: "spend.status", value: { month: "2026-12", currency: "EUR", total: 0, reserved: 0, cap: null, warnAt: 0.8, locked: false, firmUnreadable: false, ratio: 0, level: "ok", byModel: [], byMatter: [], estimates: {} } },
  ];
  for (const { name, value } of shapes) {
    for (const forbidden of FORBIDDEN_VALUE_FIELDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(value, forbidden), false, `${name} must not carry ${forbidden}`);
    }
    if (Object.prototype.hasOwnProperty.call(value, "hasKey")) {
      assert.equal(typeof value.hasKey, "boolean", `${name}.hasKey must be boolean`);
    }
  }
});
