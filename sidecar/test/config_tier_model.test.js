"use strict"
/**
 * Direct tests for config TIER / LLM_MODEL_NAME / LLM_MODEL env pins.
 * Pinned:
 *   - LEXVAULT_LLM_MODEL overrides LLM_MODEL_NAME and LLM_MODEL.
 *   - LLM_MODEL_NAME defaults to 'lotus-2-reasoning-q4_k_m' when unset.
 *   - LLM_MODEL mirrors LLM_MODEL_NAME.
 *   - LEXVAULT_TIER overrides TIER.
 *   - TIER defaults to a non-empty platform string when unset.
 *
 *   node --test sidecar/test/config_tier_model.test.js
 */
const test = require('node:test')
const assert = require('assert')
const os = require('os')

function loadConfig(env) {
  const saved = {}
  const keys = ['LEXVAULT_LLM_MODEL', 'LEXVAULT_TIER', 'LEXVAULT_LLM_URL_STRICT', 'LEXVAULT_DATA_DIR']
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

test('LLM_MODEL_NAME defaults to lotus-2-reasoning-q4_k_m when env unset', () => {
  const { config, restore } = loadConfig({ LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.strictEqual(config.LLM_MODEL_NAME, 'lotus-2-reasoning-q4_k_m')
  } finally { restore() }
})

test('LEXVAULT_LLM_MODEL overrides LLM_MODEL_NAME', () => {
  const { config, restore } = loadConfig({ LEXVAULT_LLM_MODEL: 'custom-model', LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.strictEqual(config.LLM_MODEL_NAME, 'custom-model')
  } finally { restore() }
})

test('LLM_MODEL mirrors LLM_MODEL_NAME', () => {
  const { config, restore } = loadConfig({ LEXVAULT_LLM_MODEL: 'mirror-model', LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.strictEqual(config.LLM_MODEL, config.LLM_MODEL_NAME)
  } finally { restore() }
})

test('LEXVAULT_TIER overrides TIER', () => {
  const { config, restore } = loadConfig({ LEXVAULT_TIER: 'apple', LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.strictEqual(config.TIER, 'apple')
  } finally { restore() }
})

test('TIER defaults to a non-empty platform string when env unset', () => {
  const { config, restore } = loadConfig({ LEXVAULT_LLM_URL_STRICT: '1' })
  try {
    assert.strictEqual(typeof config.TIER, 'string')
    assert.ok(config.TIER.length > 0)
  } finally { restore() }
})
