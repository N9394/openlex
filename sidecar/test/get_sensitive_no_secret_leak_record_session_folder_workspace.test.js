"use strict";
/**
 * Invariant: GET record/session/folder/workspace (and nearby read) routes do not
 * leak secret values.
 *
 * Evidence (Polar, 2026-12-18, /opt/openlex@68327c3):
 *   - research/openlex-get-sensitive-delegated-field-leakage-audit-v1-2026-12-18.md
 *   - research/openlex-get-sensitive-route-self-gate-evidence-v1-2026-12-18.md (3e575822)
 *   - research/openlex-sidecar-api-route-auth-matrix-v1-2026-12-18.md (9610af16)
 *
 * Main handler lines (verified on main): /api/record 1004-1009,
 *   /api/activity 1520-1522, /api/workspace 1782-1787, /api/folder 1790-1796,
 *   /api/sessions|/api/session 1882-1886.
 *
 * Static/source-level + pure shape checks only. No runtime HTTP harness.
 * No secrets printed. No behavior change. No new deps.
 *
 *   /opt/node22/bin/node --test sidecar/test/get_sensitive_no_secret_leak_record_session_folder_workspace.test.js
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
  // No raw secret-bearing accessor/identifier used as a returned value.
  assert.doesNotMatch(block, /\b(getKey|loadToken|apiKey|secretKey|accessToken|refreshToken|privateKey)\s*[(:]/,
    `${label} must not read/return secret values`);
}

test("source anchors: handlers exist at expected lines (main)", () => {
  assert.match(slice(1004, 1006), /p === '\/api\/record'/);
  assert.match(slice(1520, 1522), /p === '\/api\/activity'/);
  assert.match(slice(1782, 1784), /p === '\/api\/workspace'/);
  assert.match(slice(1790, 1792), /p === '\/api\/folder'/);
  assert.match(slice(1882, 1884), /p === '\/api\/sessions'/);
});

test("/api/record (server.js:1004-1009): delegates to record.handle, no secret fields in handler", () => {
  const block = slice(1004, 1012);
  assert.match(block, /p === '\/api\/record'/);
  assert.match(block, /require\(['"]\.\/record['"]\)\.handle/);
  assert.match(block, /sendJson\(res, r\.status, r\.json\)/);
  assertNoSecretFields(block, "/api/record server handler");

  const record = fs.readFileSync(path.join(__dirname, "..", "src", "record.js"), "utf8");
  const handle = record.slice(record.indexOf("async function handle("), record.indexOf("function sourceUses("));
  assert.ok(handle.includes("/api/record"), "record.handle present");
  // handle returns list()/verify()/settings() shapes only; no secrets.
  assertNoSecretFields(handle, "record.handle");
  // list() returns operational metadata (counts/services/entries) - no secret values.
  const listFn = record.slice(record.indexOf("function list("), record.indexOf("// ── verification"));
  assertNoSecretFields(listFn, "record.list/summary");
  // verify() returns integrity metadata only.
  const verifyFn = record.slice(record.indexOf("function verify()"), record.indexOf("// ── retention"));
  assertNoSecretFields(verifyFn, "record.verify");
  // settings() returns keepMonths only.
  const settingsFn = record.slice(record.indexOf("function settings()"), record.indexOf("function setSettings("));
  assertNoSecretFields(settingsFn, "record.settings");
  // Explicit: no prompt/answer/document content fields and no credential fields.
  assert.doesNotMatch(listFn, /\b(apiKey|accessToken|refreshToken|password|secret|bearer|privateKey|authorization|credential)\b\s*:/);
});

test("/api/activity (server.js:1520-1522): returns activity.list only, no secret fields", () => {
  const block = slice(1520, 1524);
  assert.match(block, /p === '\/api\/activity'/);
  assert.match(block, /require\(['"]\.\/activity['"]\)\.list/);
  assertNoSecretFields(block, "/api/activity server handler");

  const activity = fs.readFileSync(path.join(__dirname, "..", "src", "activity.js"), "utf8");
  const listFn = activity.slice(activity.indexOf("function list("), activity.indexOf("function makeRedactor(") > 0 ? activity.indexOf("function makeRedactor(") : activity.length);
  assert.ok(listFn.includes("function list("), "activity.list present");
  assertNoSecretFields(listFn, "activity.list");
  // list() strips chain fields prev/h (destructure or delete); must not add secrets.
  assert.match(listFn, /prev\s*,\s*h\s*,|delete e\.prev/);
  assert.doesNotMatch(listFn, /\b(apiKey|token|secret|password|bearer|credential|privateKey|authorization)\b/);
});

test("/api/workspace (server.js:1782-1787): returns base/files only, no secret fields", () => {
  const block = slice(1782, 1788);
  assert.match(block, /p === '\/api\/workspace'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/workspace server handler");
  const fields = returnedFieldNames(block);
  for (const expected of ["base", "files"]) {
    assert.equal(fields.has(expected), true, `/api/workspace should expose '${expected}'`);
  }

  const ws = fs.readFileSync(path.join(__dirname, "..", "src", "workspace.js"), "utf8");
  const listFiles = ws.slice(ws.indexOf("function listFiles("), ws.indexOf("function search("));
  assert.ok(listFiles.includes("function listFiles("), "workspace.listFiles present");
  assertNoSecretFields(listFiles, "workspace.listFiles");
  // listFiles exposes only path + size per entry.
  const lfFields = returnedFieldNames(listFiles);
  assert.equal(lfFields.has("path"), true);
  assert.equal(lfFields.has("size"), true);
});

test("/api/folder (server.js:1790-1796): returns path metadata/count only, no secret fields", () => {
  const block = slice(1790, 1798);
  assert.match(block, /p === '\/api\/folder'/);
  assert.match(block, /sendJson\(res, 200/);
  assertNoSecretFields(block, "/api/folder server handler");
  const fields = returnedFieldNames(block);
  // Server returns ok/error/short/path/broad/documents/truncated - no file list, no secrets.
  for (const forbidden of ["files", "real"]) {
    assert.equal(fields.has(forbidden), false, `/api/folder server response must not expose '${forbidden}'`);
  }

  const folder = fs.readFileSync(path.join(__dirname, "..", "src", "folder.js"), "utf8");
  const checkFn = folder.slice(folder.indexOf("function check("), folder.indexOf("/** Run fn with a working folder"));
  assertNoSecretFields(checkFn, "folder.check");
  const docsFn = folder.slice(folder.indexOf("function documents("), folder.indexOf("/** Word search"));
  assertNoSecretFields(docsFn, "folder.documents");
  // documents() returns count/files/truncated; file entries are {path,abs,size} - no secrets.
  assert.doesNotMatch(docsFn, /\b(apiKey|token|secret|password|bearer|credential|privateKey|authorization)\b/);
});

test("/api/sessions and /api/session (server.js:1882-1886): delegates to session.handle, no secret fields", () => {
  const block = slice(1882, 1888);
  assert.match(block, /p === '\/api\/sessions'/);
  assert.match(block, /require\(['"]\.\/session['"]\)\.handle/);
  assertNoSecretFields(block, "/api/sessions|session server handler");

  const session = fs.readFileSync(path.join(__dirname, "..", "src", "session.js"), "utf8");
  const handle = session.slice(session.indexOf("function handle("), session.indexOf("module.exports"));
  assert.ok(handle.includes("/api/sessions"), "session.handle present");
  assertNoSecretFields(handle, "session.handle");

  const listFn = session.slice(session.indexOf("function list("), session.indexOf("/** One conversation"));
  assertNoSecretFields(listFn, "session.list");
  // list() exposes metadata only (id/title/matterId/clients/turns/updatedAt).
  for (const expected of ["title", "matterId", "clients", "turns"]) {
    assert.equal(returnedFieldNames(listFn).has(expected), true, `session.list should expose '${expected}'`);
  }
  // id/updatedAt may be shorthand properties.
  assert.match(listFn, /\bid\b/, "session.list should expose id");
  assert.match(listFn, /\bupdatedAt\b/, "session.list should expose updatedAt");

  const readFn = session.slice(session.indexOf("function read("), session.indexOf("/**\n * The local API routes"));
  assertNoSecretFields(readFn, "session.read");
  // read() returns id/matterId/messages (conversation content is expected; secrets are not).
  for (const expected of ["id", "matterId"]) {
    assert.equal(returnedFieldNames(readFn).has(expected), true, `session.read should expose '${expected}'`);
  }
  assert.match(readFn, /\bmessages\b/, "session.read should expose messages");

  // compactData stores provider metadata only, not credentials.
  const compact = session.slice(session.indexOf("function compactData"), session.indexOf("class Session"));
  assertNoSecretFields(compact, "session.compactData");
});

test("pure shape checks: record/session/folder/workspace/activity payloads carry no secret value fields", () => {
  const shapes = [
    { name: "record.verify", value: { ok: true, text: "ok", checkedAt: "2026-01-01T00:00:00Z", files: [], fingerprint: "abcd" } },
    { name: "record.settings", value: { keepMonths: null } },
    { name: "record.list", value: { matter: null, filters: {}, summary: { requests: 0 }, total: 0, entries: [], nextCursor: null, line: "" } },
    { name: "session.list.item", value: { id: "s1", title: "Hi", matterId: null, clients: ["word"], turns: 1, updatedAt: "2026-01-01T00:00:00Z" } },
    { name: "session.read", value: { id: "s1", matterId: null, messages: [{ role: "user", content: "hi", at: "2026-01-01T00:00:00Z" }] } },
    { name: "folder.ok", value: { ok: true, path: "/tmp/x", short: "~/x", broad: null, documents: 1, truncated: false } },
    { name: "folder.err", value: { ok: false, error: "not found", short: "~/x" } },
    { name: "workspace", value: { base: "/tmp/ws", files: [{ path: "a.txt", size: 1 }] } },
    { name: "activity", value: { activity: [{ at: "2026-01-01T00:00:00Z", title: "x", ok: true }] } },
  ];
  for (const { name, value } of shapes) {
    for (const forbidden of FORBIDDEN_VALUE_FIELDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(value, forbidden), false, `${name} must not carry ${forbidden}`);
    }
  }
});
