"use strict";
/**
 * Direct unit tests for policy.js (data-policy enforcement).
 *
 * Security properties pinned: local-only mode blocks cloud providers,
 * local providers always allowed, allow-list permits only listed providers,
 * region restrictions enforced, invalid modes rejected, ALS context
 * (withMatter/observeModels/reportModel/withRequest/withRedaction) works,
 * audit writes JSONL. No network, no LLM calls.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function freshPolicy(tmpDir) {
  // Set env before requiring config/policy so DATA_DIR resolves to tmpDir.
  process.env.LEXVAULT_DATA_DIR = tmpDir;
  // Clear module caches for config, policy, chain, agents, matters to get fresh state.
  for (const k of Object.keys(require.cache)) {
    if (k.includes("/sidecar/src/config.js") || k.includes("/sidecar/src/policy.js") ||
        k.includes("/sidecar/src/chain.js") || k.includes("/sidecar/src/agents.js") ||
        k.includes("/sidecar/src/matters.js") || k.includes("/sidecar/src/distribution.js")) {
      delete require.cache[k];
    }
  }
  return require("../src/policy");
}

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "openlex-policy-"));
}

test("MODES contains local-only and allow-list", () => {
  const dir = makeTmp();
  const { MODES } = freshPolicy(dir);
  assert.deepEqual(MODES, ["local-only", "allow-list"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("default policy is local-only", () => {
  const dir = makeTmp();
  const { load } = freshPolicy(dir);
  const p = load();
  assert.equal(p.default.mode, "local-only");
  assert.deepEqual(p.matters, {});
  fs.rmSync(dir, { recursive: true, force: true });
});

test("local-only blocks cloud provider (security-critical)", () => {
  const dir = makeTmp();
  const { check } = freshPolicy(dir);
  const res = check({ id: "anthropic", local: false }, null);
  assert.equal(res.allowed, false);
  assert.match(res.reason, /local-only/);
  assert.match(res.reason, /anthropic/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("local-only allows local provider", () => {
  const dir = makeTmp();
  const { check } = freshPolicy(dir);
  const res = check({ id: "ollama", local: true }, null);
  assert.equal(res.allowed, true);
  assert.equal(res.reason, "local provider");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("allow-list permits listed cloud provider", () => {
  const dir = makeTmp();
  const { save, check } = freshPolicy(dir);
  save({ default: { mode: "allow-list", providers: ["anthropic"] }, matters: {} });
  const res = check({ id: "anthropic", local: false }, null);
  assert.equal(res.allowed, true);
  assert.match(res.reason, /allow-listed/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("allow-list blocks unlisted cloud provider", () => {
  const dir = makeTmp();
  const { save, check } = freshPolicy(dir);
  save({ default: { mode: "allow-list", providers: ["anthropic"] }, matters: {} });
  const res = check({ id: "openai", local: false }, null);
  assert.equal(res.allowed, false);
  assert.match(res.reason, /not on the allow-list/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("allow-list with region restriction blocks wrong region", () => {
  const dir = makeTmp();
  const { save, check } = freshPolicy(dir);
  save({ default: { mode: "allow-list", providers: ["azure"], regions: ["eu"] }, matters: {} });
  const res = check({ id: "azure", local: false, region: "us-east-1" }, null);
  assert.equal(res.allowed, false);
  assert.match(res.reason, /outside the approved regions/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("allow-list with region restriction allows matching region prefix", () => {
  const dir = makeTmp();
  const { save, check } = freshPolicy(dir);
  save({ default: { mode: "allow-list", providers: ["azure"], regions: ["eu"] }, matters: {} });
  const res = check({ id: "azure", local: false, region: "eu-central-1" }, null);
  assert.equal(res.allowed, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("allow-list with region restriction blocks provider with no pinned region", () => {
  const dir = makeTmp();
  const { save, check } = freshPolicy(dir);
  save({ default: { mode: "allow-list", providers: ["azure"], regions: ["eu"] }, matters: {} });
  const res = check({ id: "azure", local: false }, null);
  assert.equal(res.allowed, false);
  assert.match(res.reason, /no pinned region/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("save rejects invalid mode", () => {
  const dir = makeTmp();
  const { save } = freshPolicy(dir);
  assert.throws(() => save({ default: { mode: "yolo" }, matters: {} }), /policy mode must be one of/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("load drops invalid saved rules and falls back to default", () => {
  const dir = makeTmp();
  const { load, POLICY_PATH } = freshPolicy(dir);
  fs.mkdirSync(path.dirname(POLICY_PATH), { recursive: true });
  fs.writeFileSync(POLICY_PATH, JSON.stringify({ default: { mode: "bad" }, matters: { m1: { mode: "nope" } } }));
  const p = load();
  assert.equal(p.default.mode, "local-only");
  assert.deepEqual(p.matters, {});
  fs.rmSync(dir, { recursive: true, force: true });
});

test("withMatter/observeModels/reportModel/withRequest/withRedaction context", async () => {
  const dir = makeTmp();
  const { withMatter, currentMatter, observeModels, reportModel, withRequest, withRedaction, redactionContext } = freshPolicy(dir);
  assert.equal(currentMatter(), null);
  await withMatter("m_42", async () => {
    assert.equal(currentMatter(), "m_42");
  });
  assert.equal(currentMatter(), null);

  const seen = [];
  await observeModels((info) => seen.push(info), async () => {
    reportModel({ provider: "local", model: "qwen" });
  });
  assert.deepEqual(seen, [{ provider: "local", model: "qwen" }]);

  let ridSeen = null;
  await withRequest("r_1", async () => {
    // audit() reads rid from store; we just verify no throw and context runs
    ridSeen = "ok";
  });
  assert.equal(ridSeen, "ok");

  await withRedaction({ id: "rc_1" }, async () => {
    assert.deepEqual(redactionContext(), { id: "rc_1" });
  });
  assert.equal(redactionContext(), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("audit writes JSONL line to temp dir", () => {
  const dir = makeTmp();
  const { audit, AUDIT_PATH } = freshPolicy(dir);
  audit({ event: "llm_call", provider: "ollama", model: "qwen", allowed: true });
  assert.ok(fs.existsSync(AUDIT_PATH));
  const lines = fs.readFileSync(AUDIT_PATH, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.event, "llm_call");
  assert.equal(rec.provider, "ollama");
  assert.equal(rec.allowed, true);
  assert.ok(rec.ts);
  fs.rmSync(dir, { recursive: true, force: true });
});
