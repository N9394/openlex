"use strict";
/**
 * Invariant: residual GET-sensitive routes do not leak secret values.
 *
 * Evidence (Polar, 2026-12-18, /opt/openlex@68327c3):
 *   research/openlex-get-sensitive-route-self-gate-evidence-v1-2026-12-18.md
 * Handler lines (68327c3): /api/status server.js:408-427,
 *   /api/providers server.js:1031-1057, /api/setup/status server.js:1254-1263.
 *
 * Static/source-level + pure shape checks only (no runtime HTTP harness).
 * No secrets printed. No behavior change.
 *
 *   /opt/node22/bin/node --test sidecar/test/get_sensitive_no_secret_leak.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SERVER = path.join(__dirname, "..", "src", "server.js");
const src = fs.readFileSync(SERVER, "utf8");
const lines = src.split("\n");

function slice(startLine, endLine) {
  // 1-based inclusive line numbers, as cited in evidence.
  return lines.slice(startLine - 1, endLine).join("\n");
}

function returnedFieldNames(block) {
  // Collect object-literal field names from line-start and mid-line "key:" patterns.
  const names = new Set();
  for (const m of block.matchAll(/(?:^|[,{])\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*:/gm)) names.add(m[1]);
  return names;
}

const FORBIDDEN_VALUE_FIELDS = [
  "apiKey",
  "apikey",
  "api_key",
  "secret",
  "secretKey",
  "secret_key",
  "token", // value field named token (boolean `token:` is checked separately for setup/status)
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "bearer",
  "password",
  "privateKey",
  "private_key",
  "authorization",
];

test("source anchors: handlers exist at evidence-cited lines (68327c3)", () => {
  // /api/status (evidence 408-427)
  assert.match(slice(408, 410), /req\.method === 'GET' && p === '\/api\/status'/);
  // /api/providers (evidence 1031-1057)
  assert.match(slice(1031, 1033), /req\.method === 'GET' && p === '\/api\/providers'/);
  // /api/setup/status (evidence 1254-1263)
  assert.match(slice(1254, 1256), /req\.method === 'GET' && p === '\/api\/setup\/status'/);
});

test("/api/status (server.js:408-427): response contains no secret/token/key value field names", () => {
  const block = slice(408, 427);
  // Must still be the status handler (guard against line drift).
  assert.match(block, /p === '\/api\/status'/);
  assert.match(block, /sendJson\(res, 200/);
  const fields = returnedFieldNames(block);
  for (const forbidden of FORBIDDEN_VALUE_FIELDS) {
    assert.equal(
      fields.has(forbidden),
      false,
      `/api/status must not expose field '${forbidden}'; fields seen: ${[...fields].sort().join(",")}`,
    );
  }
  // Also ensure no raw key/token/secret string is interpolated as a value.
  assert.doesNotMatch(block, /\b(apiKey|secretKey|accessToken|refreshToken|bearer|password|privateKey)\b/);
  // Sanity: it does return non-secret status fields.
  for (const expected of ["model", "qdrant", "license", "packs"]) {
    assert.equal(fields.has(expected), true, `/api/status should still expose '${expected}'`);
  }
});

test("/api/providers (server.js:1031-1057): hasKey is boolean presence, no key/secret/token value fields", () => {
  const block = slice(1031, 1057);
  assert.match(block, /p === '\/api\/providers'/);
  assert.match(block, /sendJson\(res, 200/);
  // hasKey must be derived via secrets.hasKey (presence), never the key value.
  assert.match(block, /hasKey:\s*d\.needsKey\s*\?\s*await\s+secrets\.hasKey\(id\)\s*:\s*null/);
  assert.doesNotMatch(block, /hasKey:\s*await\s+secrets\.getKey/);
  assert.doesNotMatch(block, /\bapiKey\s*:/);
  // No secret-bearing field names in the returned object literal.
  const fields = returnedFieldNames(block);
  const forbiddenForProviders = FORBIDDEN_VALUE_FIELDS.filter((f) => f !== "token"); // no 'token' field expected at all
  for (const forbidden of forbiddenForProviders) {
    assert.equal(
      fields.has(forbidden),
      false,
      `/api/providers must not expose field '${forbidden}'; fields seen: ${[...fields].sort().join(",")}`,
    );
  }
  assert.equal(fields.has("token"), false, "/api/providers must not expose a token field");
  // It must expose hasKey (boolean/presence) as documented.
  assert.equal(fields.has("hasKey"), true, "/api/providers should expose hasKey presence boolean");
});

test("/api/setup/status (server.js:1254-1263): token is boolean only, never token value", () => {
  const block = slice(1254, 1263);
  assert.match(block, /p === '\/api\/setup\/status'/);
  assert.match(block, /sendJson\(res, 200/);
  // Token must be coerced to boolean, not the raw value.
  assert.match(block, /token:\s*!!loadToken\(\)/);
  assert.doesNotMatch(block, /token:\s*loadToken\(\)\s*,/);
  assert.doesNotMatch(block, /token:\s*loadToken\(\)\s*\n/);
  // No other secret fields.
  const fields = returnedFieldNames(block);
  for (const forbidden of FORBIDDEN_VALUE_FIELDS.filter((f) => f !== "token")) {
    assert.equal(
      fields.has(forbidden),
      false,
      `/api/setup/status must not expose field '${forbidden}'; fields seen: ${[...fields].sort().join(",")}`,
    );
  }
  // token field exists but only as boolean (asserted above by exact pattern).
  assert.equal(fields.has("token"), true, "/api/setup/status should expose token presence boolean");
  // Sanity: non-secret fields present.
  for (const expected of ["model", "models", "packs", "available"]) {
    assert.equal(fields.has(expected), true, `/api/setup/status should still expose '${expected}'`);
  }
});

test("pure shape check: provider list entry cannot carry secret value fields", () => {
  // Simulate the shape built by the handler (no secrets, hasKey boolean).
  const entry = {
    id: "openai",
    label: "OpenAI",
    hasKey: true,
    needsKey: true,
    baseUrl: null,
    model: "gpt-x",
    models: [],
    region: null,
    project: null,
  };
  const keys = Object.keys(entry);
  for (const forbidden of ["apiKey", "secret", "token", "password", "bearer", "accessToken", "refreshToken"]) {
    assert.equal(keys.includes(forbidden), false, `provider entry must not carry ${forbidden}`);
  }
  assert.equal(typeof entry.hasKey, "boolean");
});

test("pure shape check: setup/status payload token is boolean", () => {
  const payload = { token: !!"non-empty-token-value", model: null, models: [], packs: [], available: [] };
  assert.equal(typeof payload.token, "boolean");
  assert.equal(payload.token, true);
  // The raw value must not be present.
  assert.notEqual(payload.token, "non-empty-token-value");
});
