"use strict"
/**
 * Direct tests for config DATA_DIR / USERDATA_DIRS invariants.
 * Pinned:
 *   - DATA_DIR honors LEXVAULT_DATA_DIR env.
 *   - DATA_DIR defaults to ~/.lexvault when env unset.
 *   - USERDATA_DIRS is a non-empty array of non-empty strings with no falsy entries.
 *   - USERDATA_DIRS includes the ~/.lexvault fallback.
 *
 *   node --test sidecar/test/config_datadir.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

function loadConfig(env) {
  const saved = {}
  const keys = ['LEXVAULT_DATA_DIR', 'LEXVAULT_LLM_URL_STRICT']
  for (const k of keys) saved[k] = process.env[k]
  for (const k of keys) delete process.env[k]
  for (const [k, v] of Object.entries(env || {})) {
    if (!Object.prototype.hasOwnProperty.call(saved, k)) saved[k] = process.env[k]
    process.env[k] = v
  }
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/src/config.js') || k.includes('/src/distribution.js')) delete require.cache[k]
  }
  const config = require('../src/config')
  return {
    config,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v
      }
      for (const k of Object.keys(require.cache)) {
        if (k.includes('/src/config.js') || k.includes('/src/distribution.js')) delete require.cache[k]
      }
    },
  }
}

test('DATA_DIR honors LEXVAULT_DATA_DIR env', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-dd-'))
  const { config, restore } = loadConfig({ LEXVAULT_DATA_DIR: tmp, LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.strictEqual(config.DATA_DIR, tmp)
  } finally {
    restore()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('DATA_DIR defaults to ~/.lexvault when env unset', () => {
  const { config, restore } = loadConfig({ LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.strictEqual(config.DATA_DIR, path.join(os.homedir(), '.lexvault'))
  } finally { restore() }
})

test('USERDATA_DIRS is a non-empty array of non-empty strings with no falsy entries', () => {
  const { config, restore } = loadConfig({ LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.ok(Array.isArray(config.USERDATA_DIRS))
    assert.ok(config.USERDATA_DIRS.length > 0)
    for (const d of config.USERDATA_DIRS) {
      assert.strictEqual(typeof d, 'string')
      assert.ok(d.length > 0)
    }
  } finally { restore() }
})

test('USERDATA_DIRS includes the ~/.lexvault fallback', () => {
  const { config, restore } = loadConfig({ LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.ok(config.USERDATA_DIRS.includes(path.join(os.homedir(), '.lexvault')))
  } finally { restore() }
})
