"use strict"
/**
 * GET /api/setup/status must be cache-only (no network, no tiers.json write).
 * Remote registry refresh is an explicit POST that requires hub/pane auth.
 *
 * Evidence: research/openlex-setup-status-side-effect-evidence-v1-2026-12-17.md
 *
 *   node --test test/setup_status_cache_only.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-setup-status-'))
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

async function get(p, headers = {}) {
  const res = await fetch(`${base}${p}`, { headers })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}

async function post(p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text }
}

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
})

test.after(() => {
  if (child && !child.killed) child.kill('SIGTERM')
  if (mock) mock.close()
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('GET /api/setup/status is cache-only (no network, no tiers.json write) on cache miss', async () => {
  registryHits = 0
  const tiersPath = path.join(DATA, 'tiers.json')
  try { fs.unlinkSync(tiersPath) } catch {}
  assert.ok(!fs.existsSync(tiersPath), 'precondition: no tiers.json cache')

  const r = await get('/api/setup/status')
  assert.strictEqual(r.status, 200, r.text)
  assert.strictEqual(typeof r.json?.token, 'boolean')
  assert.ok('model' in (r.json || {}), 'model field present')
  assert.ok(Array.isArray(r.json?.models), 'models is array')
  assert.ok(Array.isArray(r.json?.packs), 'packs is array')
  assert.deepStrictEqual(r.json?.available, [], 'available must be empty when no cache exists')

  assert.strictEqual(registryHits, 0, 'GET must not hit remote registry')
  assert.ok(!fs.existsSync(tiersPath), 'GET must not create tiers.json cache')
})

test('POST /api/setup/status/refresh requires hub/pane token', async () => {
  registryHits = 0
  const noCred = await post('/api/setup/status/refresh', {})
  assert.strictEqual(noCred.status, 401, noCred.text)

  const wrong = await post('/api/setup/status/refresh', {}, { Authorization: `Bearer ${'0'.repeat(64)}` })
  assert.strictEqual(wrong.status, 401, wrong.text)
  assert.strictEqual(registryHits, 0, 'unauth refresh must not hit remote registry')
})

test('POST /api/setup/status/refresh fetches registry when authorized and GET then reads cache', async () => {
  registryHits = 0
  const tiersPath = path.join(DATA, 'tiers.json')
  try { fs.unlinkSync(tiersPath) } catch {}

  const auth = { Authorization: `Bearer ${token}` }
  const r = await post('/api/setup/status/refresh', {}, auth)
  assert.strictEqual(r.status, 200, r.text)
  assert.deepStrictEqual(r.json?.available, ['lotus-test'])
  assert.strictEqual(registryHits, 1, 'authorized refresh should fetch registry once')
  assert.ok(fs.existsSync(tiersPath), 'refresh should write tiers.json cache')

  // GET now reads cache only (no new network hit)
  const before = registryHits
  const g = await get('/api/setup/status')
  assert.strictEqual(g.status, 200, g.text)
  assert.deepStrictEqual(g.json?.available, ['lotus-test'])
  assert.strictEqual(registryHits, before, 'GET must not fetch after cache exists')
})
