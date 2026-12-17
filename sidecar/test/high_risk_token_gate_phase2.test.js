"use strict"
/**
 * Phase-2 token gate regression (2026-12-17 spec, 68327c3 baseline).
 * Covers: POST /api/chat, /api/analyse, /api/document/analyze,
 * /api/workflows/run, /api/providers/test and GET/POST /api/setup/status split.
 *
 * Each gated route: 401 no-cred, 401 wrong bearer, non-401 valid token, non-401 same-origin pane.
 * SSE routes must not start an event stream before auth (401 is JSON).
 *
 *   node --test test/high_risk_token_gate_phase2.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-phase2-gate-'))
let child = null
let base = ''
let token = ''
let mock = null
let mockBase = ''
let registryHits = 0

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

async function req(method, p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text, headers: res.headers }
}
const post = (p, body, headers) => req('POST', p, body, headers)
const get = (p, headers) => req('GET', p, undefined, headers)

async function waitForHealth() {
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) return } catch {}
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
}

test.before(async () => {
  mock = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/app/tiers') {
      registryHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ models: { 'lotus-test': { url: 'http://example.invalid/model.gguf' } } }))
      return
    }
    res.writeHead(404); res.end('not found')
  })
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
  mockBase = `http://127.0.0.1:${mock.address().port}`

  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_LICENSE_URL: mockBase,
      OPENLEX_MONITORS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await waitForHealth()
  token = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
  assert.match(token, /^[a-f0-9]{64}$/)

  // Seed a workspace so folderFor() resolves when an authed request reaches it.
  const ws = path.join(DATA, 'workspace')
  fs.mkdirSync(ws, { recursive: true })
  const seeded = await post('/api/config/workspace', { path: ws }, { Authorization: `Bearer ${token}` })
  assert.strictEqual(seeded.status, 200, `workspace seed failed: ${seeded.text}`)
})

test.after(async () => {
  if (mock) mock.close()
  if (child && !child.killed) {
    child.kill('SIGTERM')
    // Windows keeps the sqlite file locked until the engine is really gone.
    await Promise.race([new Promise((r) => child.once('exit', r)), new Promise((r) => setTimeout(r, 5000))])
  }
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

const WRONG = { Authorization: `Bearer ${'0'.repeat(64)}` }
const AUTH = () => ({ Authorization: `Bearer ${token}` })
const PANE = () => ({ Origin: base, 'Sec-Fetch-Site': 'same-origin' })

function assertNoSseBeforeAuth(r, label) {
  const ct = String(r.headers.get('content-type') || '')
  assert.doesNotMatch(ct, /text\/event-stream/i, `${label} must not start SSE before auth (got ${ct})`)
  assert.doesNotMatch(r.text, /^event:/m, `${label} must not emit SSE event before auth`)
}

async function assertGate(p, body, { pastGate, sse }) {
  const noCred = await post(p, body, {})
  assert.strictEqual(noCred.status, 401, `${p} no-cred: expected 401, got ${noCred.status}: ${noCred.text}`)
  assert.match(String(noCred.json?.error || ''), /hub token required/i)
  if (sse) assertNoSseBeforeAuth(noCred, `${p} no-cred`)

  const wrong = await post(p, body, WRONG)
  assert.strictEqual(wrong.status, 401, `${p} wrong-bearer: expected 401, got ${wrong.status}: ${wrong.text}`)
  assert.match(String(wrong.json?.error || ''), /hub token required/i)
  if (sse) assertNoSseBeforeAuth(wrong, `${p} wrong-bearer`)

  const authed = await post(p, body, AUTH())
  assert.notStrictEqual(authed.status, 401, `${p} valid-token must pass gate, got 401: ${authed.text}`)
  await pastGate(authed, 'valid-token')

  const pane = await post(p, body, PANE())
  assert.notStrictEqual(pane.status, 401, `${p} pane-request must pass gate, got 401: ${pane.text}`)
  await pastGate(pane, 'pane')
}

function assertPastGateNonAuthSse(r, phase, label) {
  // Past auth: handler may return SSE error (no model / missing precondition) or 400.
  // It MUST NOT be the auth 401.
  assert.notStrictEqual(r.status, 401, `${label} (${phase})`)
  if (r.status === 200) {
    const ct = String(r.headers.get('content-type') || '')
    assert.match(ct, /text\/event-stream/i, `${label} (${phase}) past gate expected SSE or non-auth response`)
  }
  assert.doesNotMatch(r.text, /hub token required/)
}

test('POST /api/providers/test is gated (provider network call)', async () => {
  await assertGate('/api/providers/test', { provider: 'openai' }, {
    sse: false,
    pastGate: (r, phase) => {
      // Handler catches provider errors and returns 200 {ok:false,...} — past gate.
      assert.notStrictEqual(r.status, 401, `providers/test (${phase})`)
      assert.strictEqual(r.status, 200, `providers/test (${phase}) expected 200 past gate, got ${r.status}: ${r.text}`)
      assert.strictEqual(typeof r.json?.ok, 'boolean', `providers/test (${phase}) should return ok field`)
      assert.doesNotMatch(r.text, /hub token required/)
    },
  })
})

test('POST /api/workflows/run is gated before SSE/body side effects', async () => {
  await assertGate('/api/workflows/run', { type: 'review' }, {
    sse: true,
    pastGate: (r, phase) => assertPastGateNonAuthSse(r, phase, 'workflows/run'),
  })
})

test('POST /api/analyse is gated before SSE/body side effects', async () => {
  await assertGate('/api/analyse', { text: 'x' }, {
    sse: true,
    pastGate: (r, phase) => assertPastGateNonAuthSse(r, phase, 'analyse'),
  })
})

test('POST /api/document/analyze is gated before SSE/body side effects', async () => {
  await assertGate('/api/document/analyze', { docId: 'd1', text: 'hello' }, {
    sse: true,
    pastGate: (r, phase) => assertPastGateNonAuthSse(r, phase, 'document/analyze'),
  })
})

test('POST /api/chat is gated before SSE/body side effects', async () => {
  await assertGate('/api/chat', { message: 'hi' }, {
    sse: true,
    pastGate: (r, phase) => assertPastGateNonAuthSse(r, phase, 'chat'),
  })
})

test('GET /api/setup/status is cache-only (no network, no tiers.json write) on cache miss', async () => {
  registryHits = 0
  const tiersPath = path.join(DATA, 'tiers.json')
  try { fs.unlinkSync(tiersPath) } catch {}
  assert.ok(!fs.existsSync(tiersPath), 'precondition: no tiers.json cache')

  const r = await get('/api/setup/status')
  assert.strictEqual(r.status, 200, r.text)
  assert.strictEqual(typeof r.json?.token, 'boolean')
  assert.ok(Array.isArray(r.json?.models), 'models is array')
  assert.ok(Array.isArray(r.json?.packs), 'packs is array')
  assert.deepStrictEqual(r.json?.available, [], 'available must be empty when no cache exists')
  assert.strictEqual(registryHits, 0, 'GET must not hit remote registry')
  assert.ok(!fs.existsSync(tiersPath), 'GET must not create tiers.json cache')
})

test('POST /api/setup/status/refresh is gated and refreshes only when authorized', async () => {
  registryHits = 0
  const noCred = await post('/api/setup/status/refresh', {})
  assert.strictEqual(noCred.status, 401, noCred.text)
  assert.match(String(noCred.json?.error || ''), /hub token required/i)

  const wrong = await post('/api/setup/status/refresh', {}, WRONG)
  assert.strictEqual(wrong.status, 401, wrong.text)
  assert.strictEqual(registryHits, 0, 'unauth refresh must not hit remote registry')

  const r = await post('/api/setup/status/refresh', {}, AUTH())
  assert.strictEqual(r.status, 200, r.text)
  assert.deepStrictEqual(r.json?.available, ['lotus-test'])
  assert.strictEqual(registryHits, 1, 'authorized refresh should fetch registry once')

  const before = registryHits
  const pane = await post('/api/setup/status/refresh', {}, PANE())
  assert.strictEqual(pane.status, 200, pane.text)
  assert.strictEqual(registryHits, before + 1, 'pane refresh should also work (authorized)')
})
