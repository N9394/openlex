"use strict";
/**
 * Item 267: provider error bodies can echo the API key (401/500 responses
 * quoting request metadata). The audit line persisted by policy.audit must
 * never contain the echoed credential — neither a Bearer/header value nor
 * an sk- shaped key — while ordinary error text survives intact. llm.js
 * additionally scrubs the exact provider key value it holds before slicing
 * the error into the audit entry.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function freshPolicy(tmpDir) {
  process.env.LEXVAULT_DATA_DIR = tmpDir;
  for (const k of Object.keys(require.cache)) {
    if (k.includes("/sidecar/src/config.js") || k.includes("/sidecar/src/policy.js") ||
        k.includes("/sidecar/src/chain.js") || k.includes("/sidecar/src/agents.js") ||
        k.includes("/sidecar/src/matters.js") || k.includes("/sidecar/src/distribution.js") ||
        k.includes("/sidecar/src/llm.js")) {
      delete require.cache[k];
    }
  }
  return require("../src/policy");
}

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "openlex-audit-scrub-"));
}

function readAudit(policy) {
  return fs.readFileSync(policy.AUDIT_PATH, "utf8");
}

test("audit error field never persists an echoed Bearer token or sk- key", () => {
  const dir = makeTmp();
  const policy = freshPolicy(dir);
  policy.audit({
    provider: "openai", call: "test", decision: "allowed", ok: false,
    error: 'openai → HTTP 401: {"error":"invalid api key sk-fakeSECRET12345", "echo":"Bearer abcDEFtok=="}',
  });
  const text = readAudit(policy);
  assert.ok(!text.includes("sk-fakeSECRET12345"), "sk- key must not reach the audit file");
  assert.ok(!text.includes("abcDEFtok=="), "Bearer token must not reach the audit file");
  assert.ok(text.includes("[redacted]"), "redaction marker recorded");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("audit reason field is scrubbed the same way", () => {
  const dir = makeTmp();
  const policy = freshPolicy(dir);
  policy.audit({
    provider: "anthropic", call: "chat", decision: "allowed", ok: false,
    reason: "x-api-key: anthropicSECRET99 rejected",
  });
  const text = readAudit(policy);
  assert.ok(!text.includes("anthropicSECRET99"), "x-api-key value must not reach the audit file");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ordinary error text survives the audit scrub unchanged", () => {
  const dir = makeTmp();
  const policy = freshPolicy(dir);
  policy.audit({
    provider: "openai", call: "chat", decision: "allowed", ok: false,
    error: "HTTP 500: upstream timeout after 30s",
  });
  const text = readAudit(policy);
  assert.ok(text.includes("HTTP 500: upstream timeout after 30s"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("llm exact-key scrub removes an arbitrarily-shaped key value", () => {
  const dir = makeTmp();
  freshPolicy(dir); // env + fresh config for llm.js requires
  const llm = require("../src/llm");
  assert.equal(typeof llm._scrubKey, "function", "llm exports the exact-key scrub helper");
  assert.equal(llm._scrubKey("err: bad key hunter2-value rejected", "hunter2-value"), "err: bad key [redacted] rejected");
  assert.equal(llm._scrubKey("no key here", "hunter2-value"), "no key here");
  assert.equal(llm._scrubKey("anything", ""), "anything");
  fs.rmSync(dir, { recursive: true, force: true });
});
