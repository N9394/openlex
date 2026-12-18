"use strict"
/**
 * Direct behaviour tests for request_guard (local API host/origin gate,
 * P0#3 surface) and config pure helpers. Shallow before (1 direct file
 * each in census); these pin the reject/accept arms.
 *
 *   node --test test/request_guard_config.test.js
 */
const test = require('node:test')
const assert = require('assert')

const guard = require('../src/request_guard')

test('parseHost parses loopback/port forms and rejects unparsable', () => {
  assert.deepStrictEqual(guard.parseHost('127.0.0.1:18001'), { host: '127.0.0.1', port: 18001 })
  assert.deepStrictEqual(guard.parseHost('localhost:18001'), { host: 'localhost', port: 18001 })
  assert.deepStrictEqual(guard.parseHost('[::1]:18001'), { host: '[::1]', port: 18001 })
  assert.deepStrictEqual(guard.parseHost('localhost'), { host: 'localhost', port: null })
  assert.strictEqual(guard.parseHost(''), null)
  assert.strictEqual(guard.parseHost('   '), null)
  assert.deepStrictEqual(guard.parseHost('evil.com:18001'), { host: 'evil.com', port: 18001 }) // parsed, but hostOk rejects
  // permissive parse: spaces are not URL-valid but parseHost accepts the token; hostOk is the gate.
  assert.deepStrictEqual(guard.parseHost('bad host:80'), { host: 'bad host', port: 80 })
  assert.strictEqual(guard.parseHost('[::1:18001'), null) // broken bracket
})

test('hostOk accepts only loopback on the engine port', () => {
  const port = 18001
  const ok = (host) => guard.hostOk({ headers: { host } }, port)
  assert.strictEqual(ok('127.0.0.1:18001'), true)
  assert.strictEqual(ok('localhost:18001'), true)
  assert.strictEqual(ok('[::1]:18001'), true)
  assert.strictEqual(ok('127.0.0.1'), false) // missing port != 18001
  assert.strictEqual(ok('evil.example:18001'), false)
  assert.strictEqual(ok('127.0.0.1:9999'), false)
  assert.strictEqual(ok(''), false)
  // missing port allowed only for 80/443 when engine runs there
  assert.strictEqual(guard.hostOk({ headers: { host: 'localhost' } }, 80), true)
  assert.strictEqual(guard.hostOk({ headers: { host: 'localhost' } }, 443), true)
})

test('originOk accepts engine origin / explicit trusted and rejects foreign', () => {
  const port = 18001
  assert.strictEqual(guard.originOk('http://127.0.0.1:18001', port), true)
  assert.strictEqual(guard.originOk('http://localhost:18001', port), true)
  assert.strictEqual(guard.originOk('https://localhost:18001', port), true)
  assert.strictEqual(guard.originOk('http://[::1]:18001', port), true)
  assert.strictEqual(guard.originOk('http://evil.example:18001', port), false)
  assert.strictEqual(guard.originOk('https://evil.example', port), false)
  assert.strictEqual(guard.originOk('file://localhost', port), false)
  assert.strictEqual(guard.originOk('not-a-url', port), false)
  assert.strictEqual(guard.originOk('http://127.0.0.1:9999', port), false)
  // explicit trusted origin
  const trusted = new Set(['app://openlex'])
  assert.strictEqual(guard.originOk('app://openlex', port, trusted), true)
  assert.strictEqual(guard.originOk('app://other', port, trusted), false)
})

test('trustedOrigins parses env list', () => {
  assert.deepStrictEqual([...guard.trustedOrigins({ OPENLEX_TRUSTED_ORIGINS: 'http://localhost:5173, app://openlex ,, ' })],
    ['http://localhost:5173', 'app://openlex'])
  assert.deepStrictEqual([...guard.trustedOrigins({})], [])
})

test('check rejects wrong host (DNS rebinding defence)', () => {
  const r = guard.check({ method: 'GET', headers: { host: 'evil.example:18001' } }, { port: 18001 })
  assert.deepStrictEqual(r, { ok: false, status: 421, error: 'wrong host' })
})

test('check rejects foreign Origin', () => {
  const r = guard.check({ method: 'POST', headers: { host: '127.0.0.1:18001', origin: 'https://evil.example' } }, { port: 18001 })
  assert.deepStrictEqual(r, { ok: false, status: 403, error: 'forbidden origin' })
})

test('check rejects cross-site / same-site fetches without trusted origin, but allows pane static GET', () => {
  const port = 18001
  const base = { host: '127.0.0.1:18001' }
  const cross = guard.check({ method: 'GET', headers: { ...base, 'sec-fetch-site': 'cross-site' } }, { port, isStatic: () => false })
  assert.deepStrictEqual(cross, { ok: false, status: 403, error: 'cross-site request refused' })
  const sameSite = guard.check({ method: 'GET', headers: { ...base, 'sec-fetch-site': 'same-site' } }, { port, isStatic: () => false })
  assert.deepStrictEqual(sameSite, { ok: false, status: 403, error: 'cross-site request refused' })
  // pane static file is allowed cross-site (no origin) when isStatic returns true
  const pane = guard.check({ method: 'GET', headers: { ...base, 'sec-fetch-site': 'cross-site' } }, { port, isStatic: () => true })
  assert.deepStrictEqual(pane, { ok: true })
  // POST cross-site is never allowed even if static
  const post = guard.check({ method: 'POST', headers: { ...base, 'sec-fetch-site': 'cross-site' } }, { port, isStatic: () => true })
  assert.deepStrictEqual(post, { ok: false, status: 403, error: 'cross-site request refused' })
})

test('check allows local no-origin/no-sec-fetch requests and same-origin pane requests', () => {
  const port = 18001
  const local = guard.check({ method: 'POST', headers: { host: '127.0.0.1:18001' } }, { port })
  assert.deepStrictEqual(local, { ok: true })
  const pane = guard.check({ method: 'POST', headers: { host: 'localhost:18001', origin: 'http://localhost:18001' } }, { port })
  assert.deepStrictEqual(pane, { ok: true })
})

// config: pure helpers only (module load has side effects, so test the pure surface)
test('config.ramCtxFor returns documented floors', () => {
  // isolate env side effects
  const saved = process.env.LEXVAULT_DATA_DIR
  process.env.LEXVAULT_DATA_DIR = '/tmp/openlex-config-test'
  for (const k of Object.keys(require.cache)) { if (k.includes('/src/config.js') || k.includes('/src/distribution.js')) delete require.cache[k] }
  const config = require('../src/config')
  try {
    assert.strictEqual(config.ramCtxFor(4), 8192)
    assert.strictEqual(config.ramCtxFor(8), 16384)
    assert.strictEqual(config.ramCtxFor(16), 65536)
    assert.strictEqual(config.ramCtxFor(32), 98304)
    assert.strictEqual(config.ramCtxFor(64), 98304)
  } finally {
    if (saved === undefined) delete process.env.LEXVAULT_DATA_DIR; else process.env.LEXVAULT_DATA_DIR = saved
  }
})

test('config defaults expose expected ports and depth presets', () => {
  const saved = {}
  for (const k of ['LEXVAULT_DATA_DIR','LEXVAULT_SIDECAR_PORT','LEXVAULT_LLM_URL_STRICT','LEXVAULT_LLM_URL']) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.LEXVAULT_DATA_DIR = '/tmp/openlex-config-test'
  for (const k of Object.keys(require.cache)) { if (k.includes('/src/config.js') || k.includes('/src/distribution.js')) delete require.cache[k] }
  const config = require('../src/config')
  try {
    assert.strictEqual(config.PORT, 18001)
    assert.strictEqual(config.DEFAULT_DEPTH, 'balanced')
    assert.deepStrictEqual(Object.keys(config.DEPTH_PRESETS).sort(), ['balanced','deep','fast','ultra'])
    assert.strictEqual(config.AGENT.MAX_HOPS, 3)
  } finally {
    for (const [k,v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
})
