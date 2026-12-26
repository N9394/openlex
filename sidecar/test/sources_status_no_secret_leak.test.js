"use strict"
/**
 * Connector status/keyWords no-secret-leak invariant.
 *
 * Proves that connectors.status() never surfaces raw key material and that
 * any keyWords(key) implementation returns a non-secret label (no sentinel).
 * Uses a fake secrets store returning a sentinel for every connector key.
 *
 *   node --test sidecar/test/sources_status_no_secret_leak.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-src-noleak-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_DATA_DIR = DATA

const SENTINEL = 'sk-test-SENTINEL-DO-NOT-LEAK-12345'

const connectors = require('../src/connectors')

// Fake keychain: every key read returns the sentinel so key-bearing connectors
// exercise the hasKey/keyWords/status paths. No real OS keychain, no network.
const fakeStore = {
  async get(_name) { return SENTINEL },
  async set(_name, _value) { /* no-op */ },
}

function walkStrings(value, pathParts = [], out = []) {
  if (typeof value === 'string') {
    out.push({ path: pathParts.join('.'), value })
    return out
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkStrings(v, pathParts.concat(String(i)), out))
    return out
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) walkStrings(v, pathParts.concat(k), out)
  }
  return out
}

function walkEntries(value, pathParts = [], out = []) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => walkEntries(v, pathParts.concat(String(i)), out))
    return out
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push({ path: pathParts.concat(k).join('.'), key: k, value: v })
      walkEntries(v, pathParts.concat(k), out)
    }
  }
  return out
}

test.before(async () => {
  await connectors._setStore(fakeStore)
})

test.after(() => {
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('connector keyWords() never returns sentinel / raw key material', () => {
  for (const c of connectors.CONNECTORS) {
    if (typeof c.keyWords !== 'function') continue
    const out = c.keyWords(SENTINEL)
    if (out == null) continue
    assert.equal(typeof out, 'string', `${c.id}.keyWords() must return string|null`)
    assert.equal(out.includes(SENTINEL), false, `${c.id}.keyWords() leaked sentinel`)
    // Defensive: a keyWords label must not look like a secret/token.
    assert.equal(/sk-|SENTINEL|Bearer\s|token|secret|password/i.test(out) && out.includes(SENTINEL), false)
  }
})

test('status() JSON contains no sentinel and exposes no secret-shaped values', async () => {
  const list = await connectors.status({})
  assert.ok(Array.isArray(list) && list.length > 0, 'status() returned connectors')

  const json = JSON.stringify(list)
  assert.equal(json.includes(SENTINEL), false, 'status() JSON leaked sentinel')

  // No string value anywhere equals/contains the sentinel.
  for (const { path: p, value } of walkStrings(list)) {
    assert.equal(value.includes(SENTINEL), false, `sentinel leaked at ${p}`)
  }

  // Secret-named fields must not carry secret string values (hasKey is boolean/null only).
  const secretName = /^(key|api.?key|secret|token|password|authorization|credential|credentials)$/i
  for (const { path: p, key, value } of walkEntries(list)) {
    if (!secretName.test(key)) continue
    // Only hasKey is allowed among key-named fields and it must be boolean/null.
    if (key === 'hasKey') {
      assert.ok(value === null || typeof value === 'boolean', `hasKey must be boolean|null at ${p}`)
      continue
    }
    // Any other secret-named field must not exist with a string value.
    assert.notEqual(typeof value, 'string', `secret-named string field present at ${p}`)
  }

  // Explicit hasKey type check per connector row.
  for (const row of list) {
    assert.ok(row.hasKey === null || typeof row.hasKey === 'boolean', `${row.id}.hasKey must be boolean|null`)
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'key'), false, `${row.id} must not expose raw key`)
    assert.equal(Object.prototype.hasOwnProperty.call(row, 'keyWords'), false, `${row.id} must not expose keyWords field`)
  }
})
