"use strict"
/**
 * Direct tests for config DEPTH_PRESETS / DEFAULT_DEPTH structural contract.
 * Pinned:
 *   - DEFAULT_DEPTH names an existing preset.
 *   - Preset key set is the known four-tier set (accidental deletion/addition is visible).
 *   - Each preset has positive ctx/hops/kvMiB/totalGiB and a non-empty label.
 *   - Context sizes ascend in fast < balanced < deep < ultra order.
 *
 *   node --test sidecar/test/config_depth_presets.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

function loadConfig() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-depth-'))
  const saved = {
    LEXVAULT_DATA_DIR: process.env.LEXVAULT_DATA_DIR,
    LEXVAULT_LLM_URL_STRICT: process.env.LEXVAULT_LLM_URL_STRICT,
  }
  process.env.LEXVAULT_DATA_DIR = data
  process.env.LEXVAULT_LLM_URL_STRICT = '1'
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

test('DEFAULT_DEPTH is a known preset', () => {
  const { config, restore } = loadConfig()
  try {
    assert.ok(Object.prototype.hasOwnProperty.call(config.DEPTH_PRESETS, config.DEFAULT_DEPTH))
  } finally { restore() }
})

test('DEPTH_PRESETS exposes the known four-tier key set', () => {
  const { config, restore } = loadConfig()
  try {
    assert.deepStrictEqual(Object.keys(config.DEPTH_PRESETS).sort(), ['balanced', 'deep', 'fast', 'ultra'])
  } finally { restore() }
})

test('each preset has sane positive fields and non-empty label', () => {
  const { config, restore } = loadConfig()
  try {
    for (const [name, p] of Object.entries(config.DEPTH_PRESETS)) {
      assert.strictEqual(typeof p.label, 'string', `${name}.label type`)
      assert.ok(p.label.length > 0, `${name}.label non-empty`)
      for (const field of ['ctx', 'hops', 'kvMiB', 'totalGiB']) {
        assert.strictEqual(typeof p[field], 'number', `${name}.${field} type`)
        assert.ok(Number.isFinite(p[field]) && p[field] > 0, `${name}.${field} positive finite`)
      }
      assert.ok(Number.isInteger(p.ctx), `${name}.ctx integer`)
      assert.ok(Number.isInteger(p.hops), `${name}.hops integer`)
      assert.ok(Number.isInteger(p.kvMiB), `${name}.kvMiB integer`)
    }
  } finally { restore() }
})

test('preset ctx sizes ascend fast < balanced < deep < ultra', () => {
  const { config, restore } = loadConfig()
  try {
    const p = config.DEPTH_PRESETS
    assert.ok(p.fast.ctx < p.balanced.ctx)
    assert.ok(p.balanced.ctx < p.deep.ctx)
    assert.ok(p.deep.ctx < p.ultra.ctx)
  } finally { restore() }
})
