"use strict";
/**
 * Direct unit tests for the secrets (OS credential store) boundary.
 *
 * Security properties pinned here: provider-id validation (path/command
 * injection surface), env-override precedence, key shape validation, and
 * base64 wrap/unwrap for non-ASCII/multiline secrets. No real OS keychain
 * is invoked: env overrides short-circuit store access, and invalid inputs
 * must throw before any platform command runs.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { envKey, _wrap, _unwrap, getKey, hasKey, hasKeyLocal, setKey, deleteKey } = require("../src/secrets");

function withEnv(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  return Promise.resolve(fn()).finally(() => {
    if (prev === undefined) delete process.env[name]; else process.env[name] = prev;
  });
}

test("envKey maps provider id to OPENLEX_KEY_<UPPER_SNAKE>", () => {
  return withEnv("OPENLEX_KEY_ANTHROPIC", "sk-test-1", async () => {
    assert.equal(envKey("anthropic"), "sk-test-1");
  });
});

test("envKey normalises dashes and dots", () => {
  return withEnv("OPENLEX_KEY_AZURE_OPENAI", "sk-test-2", async () => {
    assert.equal(envKey("azure-openai"), "sk-test-2");
    assert.equal(envKey("azure.openai"), "sk-test-2");
  });
});

test("envKey returns null when unset", () => {
  return withEnv("OPENLEX_KEY_MISSING_PROVIDER", undefined, async () => {
    assert.equal(envKey("missing-provider"), null);
  });
});

test("wrap/unwrap round-trips ASCII secret unchanged in meaning", () => {
  const plain = "sk-abc123";
  const wrapped = _wrap(plain);
  assert.equal(wrapped, plain); // ASCII stays plain
  assert.equal(_unwrap(wrapped), plain);
});

test("wrap/unwrap round-trips multiline UTF-8 secret (e.g. JSON key)", () => {
  const plain = '{\n  "type": "service_account",\n  "key": "äöü\\nline"\n}';
  const wrapped = _wrap(plain);
  assert.match(wrapped, /^b64:/);
  assert.notEqual(wrapped, plain);
  assert.equal(_unwrap(wrapped), plain);
});

test("unwrap leaves non-prefixed values intact", () => {
  assert.equal(_unwrap("plain-value"), "plain-value");
  assert.equal(_unwrap(""), "");
  assert.equal(_unwrap(null), null);
});

test("getKey returns env override and does not require OS keychain", () => {
  return withEnv("OPENLEX_KEY_ENVONLY", "env-secret", async () => {
    assert.equal(await getKey("envonly"), "env-secret");
    assert.equal(await hasKey("envonly"), true);
  });
});

test("setKey rejects invalid provider ids before touching the keychain", async () => {
  const bad = ["../evil", "..\\evil", "has space", "UPPER", "semi;colon", "a/b", "a".repeat(41), "", "dot.name"];
  for (const id of bad) {
    await assert.rejects(() => setKey(id, "sk-test"), /invalid provider id/, `id should be rejected: ${JSON.stringify(id)}`);
  }
});

test("getKey/deleteKey/hasKey reject invalid provider ids before touching the keychain", async () => {
  const bad = "../evil";
  await assert.rejects(() => getKey(bad), /invalid provider id/);
  await assert.rejects(() => deleteKey(bad), /invalid provider id/);
  await assert.rejects(() => hasKey(bad), /invalid provider id/);
});

test("setKey rejects missing/empty/oversized/non-string keys", async () => {
  await assert.rejects(() => setKey("validid", ""), /invalid API key/);
  await assert.rejects(() => setKey("validid", "   "), /invalid API key/);
  await assert.rejects(() => setKey("validid", null), /invalid API key/);
  await assert.rejects(() => setKey("validid", 123), /invalid API key/);
  await assert.rejects(() => setKey("validid", "x".repeat(16385)), /invalid API key/);
});

test("valid id boundary: lowercase, digits, dash, underscore, length 1-40 accepted by validator", async () => {
  // These reach past validation; on Linux without secret-tool they fail with
  // a command error, not an "invalid provider id" error. That proves the
  // validator accepted the id.
  const ids = ["a", "a0", "a-b_c9", "a".repeat(40)];
  for (const id of ids) {
    // deleteKey clears cache then tries platform delete; it swallows errors.
    // So it must NOT throw invalid provider id.
    await deleteKey(id); // should not throw "invalid provider id"
  }
  // getKey will try the store and may return null (no secret-tool) but must
  // not throw invalid provider id.
  for (const id of ids) {
    const err = await getKey(id).then(() => null, (e) => e);
    if (err) assert.doesNotMatch(String(err.message || err), /invalid provider id/, `id should be accepted: ${id}`);
  }
});

test("deleteKey clears cached/env-independent state and does not throw for missing key", async () => {
  // Use a valid id that is not in env and not in store; delete should be safe.
  await deleteKey("nonexistent_test_key");
  await deleteKey("nonexistent_test_key"); // idempotent
});

test("hasKeyLocal answers from the env override without touching the keychain", () => {
  return withEnv("OPENLEX_KEY_LOCALONLY", "env-secret", async () => {
    assert.equal(hasKeyLocal("localonly"), true);
  });
});

test("hasKeyLocal is false when neither env nor cache has the key (never spawns)", () => {
  return withEnv("OPENLEX_KEY_LOCALONLYCHECK", undefined, async () => {
    // A never-read id: no env, empty cache. Any keychain spawn here would be
    // a platform command attempt; hasKeyLocal must not make one.
    assert.equal(hasKeyLocal("localonlycheck"), false);
  });
});

test("hasKeyLocal rejects invalid provider ids synchronously", () => {
  assert.throws(() => hasKeyLocal("../evil"), /invalid provider id/);
});

test("env override wins over missing store (getKey/hasKey)", async () => {
  const id = "precedence_test";
  const envName = "OPENLEX_KEY_PRECEDENCE_TEST";
  return withEnv(envName, "env-wins", async () => {
    assert.equal(await getKey(id), "env-wins");
    assert.equal(await hasKey(id), true);
  });
});
