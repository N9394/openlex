"use strict"
/**
 * Pin sidecar port + Qdrant config defaults and env overrides.
 *
 *   node --test test/config_port_qdrant.test.js
 */

const test = require('node:test')
const assert = require('assert')
const { execFileSync } = require('child_process')
const path = require('path')

const SIDEcar = path.join(__dirname, '..')

function load(expr, env = {}) {
  return execFileSync(process.execPath, ['-e', `process.stdout.write(String(${expr}))`], {
    cwd: SIDEcar,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  }).toString()
}

function loadJSON(expr, env = {}) {
  return JSON.parse(execFileSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(${expr}))`], {
    cwd: SIDEcar,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  }).toString())
}

test('PORT defaults to 18001 and honors LEXVAULT_SIDECAR_PORT', () => {
  assert.strictEqual(load("require('./src/config').PORT"), '18001')
  assert.strictEqual(load("require('./src/config').PORT", { LEXVAULT_SIDECAR_PORT: '19099' }), '19099')
})

test('QDRANT_BASE defaults to localhost:16333 and honors LEXVAULT_QDRANT_URL', () => {
  assert.strictEqual(load("require('./src/config').QDRANT_BASE"), 'http://127.0.0.1:16333')
  assert.strictEqual(
    load("require('./src/config').QDRANT_BASE", { LEXVAULT_QDRANT_URL: 'http://127.0.0.1:9999' }),
    'http://127.0.0.1:9999',
  )
})

test('QDRANT_COLLECTION is the fixed local collection name', () => {
  // Not env-configurable by design (single local collection); pin the constant.
  const cfg = loadJSON("(({QDRANT_COLLECTION}) => ({QDRANT_COLLECTION}))(require('./src/config'))")
  assert.strictEqual(cfg.QDRANT_COLLECTION, 'legal_chunks_local')
})

test('port/qdrant defaults hold together (no cross-talk)', () => {
  const cfg = loadJSON("(({PORT,QDRANT_BASE,QDRANT_COLLECTION}) => ({PORT,QDRANT_BASE,QDRANT_COLLECTION}))(require('./src/config'))")
  assert.deepStrictEqual(cfg, {
    PORT: 18001,
    QDRANT_BASE: 'http://127.0.0.1:16333',
    QDRANT_COLLECTION: 'legal_chunks_local',
  })
})
