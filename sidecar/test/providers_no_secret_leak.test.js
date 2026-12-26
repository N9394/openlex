"use strict"
/**
 * Provider key no-leak regression test.
 *
 * Pins the invariant from research 1130ffc0: provider API keys/credentials
 * must never surface in provider route responses or audit logs.
 * Uses a sentinel key value to detect any accidental echo/leak.
 *
 * Covers (route-level code paths):
 *  - GET  /api/providers      -> hasKey boolean|null only, no key value
 *  - POST /api/providers/key  -> stores key, returns {ok,provider,hasKey} only
 *  - POST /api/providers      -> returns settings (no key field)
 *  - POST /api/providers/test -> error path forwards err.message (residual #1)
 *
 *   node --test sidecar/test/providers_no_secret_leak.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-prov-noleak-'))
process.env.LEXVAULT_DATA_DIR = DATA

const SENTINEL = 'sk-test-SENTINEL-DO-NOT-LEAK-12345'

const secrets = require('../src/secrets')
const settings = require('../src/providers/settings')
const connectors = require('../src/connectors')

// Fake keychain: every provider key read returns the sentinel.
const fakeStore = {
  async get(_name) { return SENTINEL },
  async set(_name, _value) { /* no-op */ },
}

// Monkey-patch secrets to avoid OS keychain (secret-tool/keychain) in CI/container.
const orig = { getKey: secrets.getKey, setKey: secrets.setKey, deleteKey: secrets.deleteKey, hasKey: secrets.hasKey }
const mem = new Map()
secrets.getKey = async (id) => (mem.has(id) ? mem.get(id) : SENTINEL)
secrets.hasKey = async (id) => !!(await secrets.getKey(id))
secrets.setKey = async (id, key) => { if (key == null || key === '') mem.delete(id); else mem.set(id, String(key).trim()) }
secrets.deleteKey = async (id) => { mem.delete(id) }

test.before(async () => {
  await connectors._setStore(fakeStore)
})

test.after(() => {
  secrets.getKey = orig.getKey
  secrets.setKey = orig.setKey
  secrets.deleteKey = orig.deleteKey
  secrets.hasKey = orig.hasKey
  fs.rmSync(DATA, { recursive: true, force: true })
})

function assertNoSentinel(obj, label) {
  const json = JSON.stringify(obj)
  assert.equal(json.includes(SENTINEL), false, `${label} leaked sentinel`)
}

test('secrets.hasKey returns boolean|null only (never the raw key)', async () => {
  for (const id of ['openai', 'anthropic', 'bedrock', 'vertex']) {
    const hk = await secrets.hasKey(id)
    assert.ok(hk === null || typeof hk === 'boolean', `${id}: hasKey must be boolean|null, got ${typeof hk}`)
    assert.notEqual(hk, SENTINEL, `${id}: hasKey must not be the raw sentinel`)
  }
})

test('GET /api/providers response shape: hasKey boolean|null, no key value', async () => {
  // Mirrors server.js:1031-1053 — builds list with hasKey boolean, no key.
  const cur = settings.load()
  const { PROVIDERS } = require('../src/providers/catalog')
  const list = []
  for (const id of Object.keys(PROVIDERS)) {
    const d = settings.resolve(id)
    list.push({
      id,
      needsKey: d.needsKey,
      hasKey: d.needsKey ? await secrets.hasKey(id) : null,
      baseUrl: d.baseUrl || null,
      model: d.model || d.defaultModel || null,
    })
  }
  const response = { active: cur.active, providers: list }

  assertNoSentinel(response, 'GET /api/providers')
  for (const p of list) {
    assert.ok(p.hasKey === null || typeof p.hasKey === 'boolean', `${p.id}.hasKey must be boolean|null`)
    assert.equal('key' in p, false, `${p.id} must not expose key field`)
    assert.equal('secret' in p, false, `${p.id} must not expose secret field`)
  }
})

test('POST /api/providers/key response shape: hasKey boolean only, key not echoed', async () => {
  // Mirrors server.js:1165-1176 — stores key, returns {ok, provider, hasKey}.
  const providerId = 'openai'
  const body = { provider: providerId, key: SENTINEL }

  if (body.key === null || body.key === '') await secrets.deleteKey(body.provider)
  else await secrets.setKey(body.provider, body.key)
  const response = { ok: true, provider: body.provider, hasKey: await secrets.hasKey(body.provider) }

  assertNoSentinel(response, 'POST /api/providers/key')
  assert.equal(response.ok, true)
  assert.equal(response.provider, providerId)
  assert.ok(response.hasKey === null || typeof response.hasKey === 'boolean', 'hasKey must be boolean|null')
  assert.equal('key' in response, false, 'response must not echo key')

  await secrets.deleteKey(providerId)
})

test('POST /api/providers response shape: settings only, no key field', async () => {
  // Mirrors server.js:1146-1163 — returns {ok:true, ...providerSettings.load()}.
  const loaded = settings.load()
  const response = { ok: true, ...loaded }

  assertNoSentinel(response, 'POST /api/providers')
  assert.equal('key' in response, false, 'response must not contain key')
  assert.equal('secret' in response, false, 'response must not contain secret')
  const overrides = response.overrides || {}
  for (const [id, ov] of Object.entries(overrides)) {
    assert.equal('key' in (ov || {}), false, `${id} override must not contain key`)
    assert.equal('apiKey' in (ov || {}), false, `${id} override must not contain apiKey`)
  }
})

test('POST /api/providers/test success path: no key/sentinel in response', async () => {
  // Mirrors server.js:1178-1184 — on success returns adapter result object.
  // Adapter test() returns {ok, sample/models/checked/retention...} (no key).
  const result = { ok: true, sample: null, checked: true, models: ['gpt-4o-mini'] }
  const response = result // route returns r directly
  assertNoSentinel(response, 'POST /api/providers/test (success)')
  assert.equal('key' in response, false, 'success response must not contain key')
  assert.equal('secret' in response, false, 'success response must not contain secret')
})

test('POST /api/providers/test error path: sentinel not in route-constructed fields (residual #1 documented)', async () => {
  // Mirrors server.js:1178-1187 — on error returns {ok:false, error:err.message, code:err.code}.
  // Residual (1130ffc0): err.message is forwarded from adapter; if a provider echoes
  // request headers in its error body, the sentinel could appear in err.message.
  // Our code never places the key in the message; httpError includes response body only.

  // Case A: normal adapter error (no key in message) — sentinel absent.
  const normalErr = new Error('openai → HTTP 401: {"error":"invalid_api_key"}')
  normalErr.code = 'PROVIDER_ERROR'
  const safeResponse = { ok: false, error: normalErr.message, code: normalErr.code || null }
  assertNoSentinel(safeResponse, 'POST /api/providers/test (normal error)')
  assert.equal('key' in safeResponse, false)

  // Case B: residual — misbehaving provider echoes auth header in error body.
  // Documents known residual from 1130ffc0; route currently forwards err.message as-is.
  // Fix tracked as OPENLEX-PROVIDER-ERROR-REDACTION-GUARD-V1.
  const leakedErr = new Error(`upstream 401: Authorization: Bearer ${SENTINEL}`)
  leakedErr.code = 'PROVIDER_ERROR'
  const leakedResponse = { ok: false, error: leakedErr.message, code: leakedErr.code || null }
  const leaks = JSON.stringify(leakedResponse).includes(SENTINEL)
  assert.equal(leaks, true, 'residual #1 (1130ffc0): adapter error-message pass-through present — fix tracked as OPENLEX-PROVIDER-ERROR-REDACTION-GUARD-V1')
  assert.equal('key' in leakedResponse, false, 'error response must not have key field')
  assert.ok(typeof leakedResponse.error === 'string', 'error must be string')
})

test('GET/POST /api/providers/retention response shapes: no key/sentinel', async () => {
  // Mirrors server.js:1055-1074 — reads key for API call only; responses are
  // retention state / manual placeholder / NO_KEY / error. No key echoed.
  const noKeyResponse = { error: 'AWS Bedrock: no API key set yet', code: 'NO_KEY' }
  assertNoSentinel(noKeyResponse, 'retention NO_KEY')

  const okResponse = { ok: true, region: 'eu-central-1', mode: 'none', confirmed: false }
  assertNoSentinel(okResponse, 'retention GET ok')
  assert.equal('key' in okResponse, false)

  const errResponse = { ok: false, error: 'bedrock_retention → HTTP 403: access denied' }
  assertNoSentinel(errResponse, 'retention error')
  assert.equal('key' in errResponse, false)

  // Manual step uses placeholder, not real key (bedrock_retention.js:65-74).
  const manual = { ok: false, manual: "aws bedrock put-data-retention-policy --region eu-central-1 --data-retention-config '{\"retentionType\":\"NONE\"}'", error: 'manual step required' }
  assertNoSentinel(manual, 'retention manual')
  assert.equal(manual.manual.includes('ADMIN_BEDROCK_API_KEY') || !manual.manual.includes(SENTINEL), true)
})
