"use strict"
/**
 * Direct tests for config.ramCtxFor (RAM-derived context floor).
 * Pinned:
 *   - Boundary values map to the documented tiers (8K/16K/64K/96K).
 *   - Monotonic: more RAM never yields a smaller context floor.
 *
 *   node --test sidecar/test/config_ramctx.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

function loadConfig() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-ramctx-'))
  const saved = { LEXVAULT_DATA_DIR: process.env.LEXVAULT_DATA_DIR, LEXVAULT_LLM_URL_STRICT: process.env.LEXVAULT_LLM_URL_STRICT }
  process.env.LEXVAULT_DATA_DIR = data
  process.env.LEXVAULT_LLM_URL_STRICT = '1' // keep resolveLlmBase() off the filesystem registry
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
      fs.rmSync(data, { recursive: true, force: true })
    },
  }
}

test('ramCtxFor boundary values map to documented tiers', () => {
  const { config, restore } = loadConfig()
  try {
    const cases = [
      [0, 8192],
      [4, 8192],
      [7.9, 8192],
      [8, 16384],
      [15.9, 16384],
      [16, 65536],
      [31.9, 65536],
      [32, 98304],
      [64, 98304],
    ]
    for (const [ramGB, expected] of cases) {
      assert.strictEqual(config.ramCtxFor(ramGB), expected, `ramCtxFor(${ramGB})`)
    }
  } finally { restore() }
})

test('ramCtxFor is monotonic non-decreasing across the range', () => {
  const { config, restore } = loadConfig()
  try {
    let prev = -1
    for (let gb = 0; gb <= 128; gb += 1) {
      const v = config.ramCtxFor(gb)
      assert.ok(v >= prev, `ramCtxFor(${gb})=${v} < prev ${prev}`)
      prev = v
    }
  } finally { restore() }
})
