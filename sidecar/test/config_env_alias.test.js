"use strict"
/**
 * Direct tests for the OPENLEX_* -> LEXVAULT_* load-time alias in config.js.
 * Pinned:
 *   - OPENLEX_LLM_URL is honored when LEXVAULT_LLM_URL is unset.
 *   - An explicit LEXVAULT_LLM_URL wins over OPENLEX_LLM_URL.
 *   - Non-colliding OPENLEX_* keys map through to LEXVAULT_*.
 *
 *   node --test sidecar/test/config_env_alias.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

function freshConfig(env) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-alias-'))
  const saved = {}
  const keys = [
    'LEXVAULT_DATA_DIR', 'LEXVAULT_LLM_URL', 'LEXVAULT_LLM_URL_STRICT',
    'LEXVAULT_SIDECAR_PORT', 'LEXVAULT_QDRANT_URL', 'LEXVAULT_TIER',
    'OPENLEX_LLM_URL', 'OPENLEX_SIDECAR_PORT', 'OPENLEX_QDRANT_URL',
  ]
  for (const k of keys) saved[k] = process.env[k]
  for (const k of keys) delete process.env[k]
  for (const [k, v] of Object.entries(env || {})) {
    if (!Object.prototype.hasOwnProperty.call(saved, k)) saved[k] = process.env[k]
    process.env[k] = v
  }
  process.env.LEXVAULT_DATA_DIR = data
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/src/config.js') || k.includes('/src/distribution.js')) delete require.cache[k]
  }
  const config = require('../src/config')
  return {
    config,
    restore() {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]
      }
      for (const k of Object.keys(require.cache)) {
        if (k.includes('/src/config.js') || k.includes('/src/distribution.js')) delete require.cache[k]
      }
      fs.rmSync(data, { recursive: true, force: true })
    },
  }
}

test('OPENLEX_LLM_URL is used when LEXVAULT_LLM_URL is unset', () => {
  const { config, restore } = freshConfig({ OPENLEX_LLM_URL: 'http://127.0.0.1:19999' })
  try {
    assert.strictEqual(config.LLM_BASE, 'http://127.0.0.1:19999')
  } finally { restore() }
})

test('explicit LEXVAULT_LLM_URL wins over OPENLEX_LLM_URL', () => {
  const { config, restore } = freshConfig({
    LEXVAULT_LLM_URL: 'http://127.0.0.1:11434',
    OPENLEX_LLM_URL: 'http://127.0.0.1:19999',
  })
  try {
    assert.strictEqual(config.LLM_BASE, 'http://127.0.0.1:11434')
  } finally { restore() }
})

test('OPENLEX_SIDECAR_PORT maps through when legacy is unset', () => {
  const { config, restore } = freshConfig({ OPENLEX_SIDECAR_PORT: '19009' })
  try {
    assert.strictEqual(config.PORT, 19009)
  } finally { restore() }
})

test('explicit LEXVAULT_SIDECAR_PORT wins over OPENLEX_SIDECAR_PORT', () => {
  const { config, restore } = freshConfig({
    LEXVAULT_SIDECAR_PORT: '18001',
    OPENLEX_SIDECAR_PORT: '19009',
  })
  try {
    assert.strictEqual(config.PORT, 18001)
  } finally { restore() }
})
