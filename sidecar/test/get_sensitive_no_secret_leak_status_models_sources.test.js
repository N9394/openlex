"use strict";
/**
 * Invariant: remaining config/model/source GET routes do not leak secret values.
 *
 * Extends PR #501 / PR #505 (get_sensitive_no_secret_leak*.test.js) to cover
 * config-shaped GET handlers not yet pinned:
 *   - GET /api/status        (server.js ~437-452)
 *   - GET /api/models        (server.js ~594-600)
 *   - GET /api/commands      (server.js ~607-610, delegates commands.handle)
 *   - GET /api/agents        (server.js ~612-618, delegates agents.handle)
 *   - GET /api/sources/law   (server.js ~641)
 *   - GET /api/sources       (server.js ~643)
 *   - GET /api/features      (server.js ~703-708)
 *
 * Static/source-level only. No runtime HTTP harness. No secrets printed.
 * No behavior change.
 *
 *   /opt/node22/bin/node --test sidecar/test/get_sensitive_no_secret_leak_status_models_sources.test.js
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
  assert.match(slice(434, 436), /p === '\/api\/status'/);
  assert.match(slice(594, 596), /p === '\/api\/models'/);
  assert.match(slice(607, 609), /p === '\/api\/commands'/);
  assert.match(slice(612, 614), /p === '\/api\/agents'/);
  assert.match(slice(641, 642), /p === '\/api\/sources\/law'/);
  assert.match(slice(643, 644), /p === '\/api\/sources'/);
  assert.match(slice(703, 705), /p === '\/api\/features'/);
});

test("/api/status (server.js:434-452): no secret/token/key value fields", () => {
  const block = slice(434, 455);
  assert.match(block, /p === '\/api\/status'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/status");
  for (const expected of ["model", "qdrant", "license", "packs"]) {
    assert.equal(returnedFieldNames(block).has(expected), true, `/api/status should expose '${expected}'`);
  }
  // Provider is reported as id/local/region/display only, not raw config.
  assert.doesNotMatch(block, /\.\s*apiKey\b/);
  assert.doesNotMatch(block, /\btoken\b\s*:/i);
});

test("/api/models (server.js:594-600): no secret/token/key value fields", () => {
  const block = slice(594, 602);
  assert.match(block, /p === '\/api\/models'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/models");
  for (const expected of ["profiles", "generic"]) {
    assert.equal(returnedFieldNames(block).has(expected), true, `/api/models should expose '${expected}'`);
  }
});

test("/api/commands (server.js:607-610): delegates, no secret fields in handler", () => {
  const block = slice(607, 612);
  assert.match(block, /p === '\/api\/commands'/);
  assert.match(block, /require\(['"]\.\/commands['"]\)\.handle/);
  assertNoSecretFields(block, "/api/commands");
  // Inspect command handler source for obvious secret reads/returns.
  const cmd = fs.readFileSync(path.join(__dirname, "..", "src", "commands.js"), "utf8");
  assertNoSecretFields(cmd.slice(0, 4000), "commands.js (head)");
});

test("/api/agents GET (server.js:612-618): delegates, no secret fields in handler", () => {
  const block = slice(612, 620);
  assert.match(block, /p === '\/api\/agents'/);
  assert.match(block, /require\(['"]\.\/agents['"]\)\.handle/);
  assertNoSecretFields(block, "/api/agents");
  // Agents may hold prompts/config; ensure no secret-value fields are named.
  const ag = fs.readFileSync(path.join(__dirname, "..", "src", "agents.js"), "utf8");
  assertNoSecretFields(ag.slice(0, 4000), "agents.js (head)");
});

test("/api/sources and /api/sources/law GET (server.js:641-644): no secret/token/key value fields", () => {
  const block = slice(641, 646);
  assert.match(block, /p === '\/api\/sources\/law'/);
  assert.match(block, /p === '\/api\/sources'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/sources GET");
  for (const expected of ["sources", "presets", "kinds", "types"]) {
    assert.equal(returnedFieldNames(block).has(expected), true, `/api/sources should expose '${expected}'`);
  }
  // Source keys are stored via secrets store; list/status must not read them.
  assert.doesNotMatch(block, /\bgetKey\s*\(/);
  assert.doesNotMatch(block, /\bsecret\b/i);
});

test("/api/features (server.js:703-708): no secret/token/key value fields", () => {
  const block = slice(703, 710);
  assert.match(block, /p === '\/api\/features'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/features");
  const fields = returnedFieldNames(block);
  assert.equal(fields.has("features"), true, "/api/features should expose 'features'");
});

test("sources.list() does not expose key/token/secret fields (sidecar/src/sources.js)", () => {
  const sources = fs.readFileSync(path.join(__dirname, "..", "src", "sources.js"), "utf8");
  const listFn = sources.slice(sources.indexOf("function list()"), sources.indexOf("function list()") + 500);
  assert.match(listFn, /function list\(\)/);
  assertNoSecretFields(listFn, "sources.list()");
  // list() maps metadata only; must not attach key/secret/auth value.
  assert.doesNotMatch(listFn, /\bkey\b\s*:/);
  assert.doesNotMatch(listFn, /\bauth\b\s*:/);
});
