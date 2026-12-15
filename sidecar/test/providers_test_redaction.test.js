"use strict"
/**
 * Pin: /api/providers/test must not relay upstream body / key fragments / raw err.message.
 * Fail-before (item189/201 @68327c3): catch returned err.message (upstream body incl partial key).
 * Pass-after: constant-safe error, no canary, no key fragment, no raw message.
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const CANARY = 'CANARY203_UPSTREAM_BODY'
const FAKE_KEY_FRAGMENT = 'sk-proj-ABCD1234EFGH5678LEAK'

function startEngine(env) {
  const port = 19000 + Math.floor(Math.random() * 800)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_SIDECAR_PORT: String(port), LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_LLM_URL_STRICT: '1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1', LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', OPENLEX_MONITORS: '0', LEXVAULT_KEEPALIVE: '1', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  return { child, port }
}

function call(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const b = body ? JSON.stringify(body) : null
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(b ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) } : {}), ...headers } }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(raw) }) } catch { resolve({ status: res.statusCode, raw }) } })
    })
    req.on('error', reject)
    if (b) req.write(b)
    req.end()
  })
}

async function waitUp(port, child) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode != null) throw new Error('engine exited early')
    try { const r = await call(port, 'GET', '/health'); if (r.status === 200) return } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('engine did not start')
}

test('providers/test redacts upstream body and raw err.message', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-provtest-'))
  const upstream = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${FAKE_KEY_FRAGMENT}`, type: 'invalid_request_error', code: 'invalid_api_key', canary: CANARY } }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  t.after(() => { upstream.close(); })

  fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify({
    active: 'openai',
    overrides: { openai: { baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, model: 'gpt-4o-mini' } },
  }))

  const { child, port } = startEngine({ LEXVAULT_DATA_DIR: dataDir, OPENLEX_KEY_OPENAI: 'sk-test-openai' })
  t.after(() => { try { child.kill() } catch {} fs.rmSync(dataDir, { recursive: true, force: true }) })
  await waitUp(port, child)

  const r = await call(port, 'POST', '/api/providers/test', { provider: 'openai' })
  assert.strictEqual(r.status, 200)
  assert.strictEqual(r.body.ok, false)
  assert.strictEqual(r.body.error, 'provider test failed')
  const blob = JSON.stringify(r.body)
  assert.ok(!blob.includes(CANARY), `leaked canary: ${blob}`)
  assert.ok(!blob.includes(FAKE_KEY_FRAGMENT), `leaked key fragment: ${blob}`)
  assert.ok(!blob.includes('Incorrect API key'), `leaked upstream message: ${blob}`)
  assert.ok(!blob.includes('api-keys'), `leaked upstream URL: ${blob}`)
  assert.ok(r.body.status === 401 || r.body.status === null || r.body.status === undefined || typeof r.body.status === 'number')
})

test('providers/test bad-baseUrl (ECONNREFUSED) does not leak raw err.message', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-provtest2-'))
  fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify({
    active: 'openai',
    overrides: { openai: { baseUrl: 'http://127.0.0.1:1/v1', model: 'gpt-4o-mini' } },
  }))
  const { child, port } = startEngine({ LEXVAULT_DATA_DIR: dataDir, OPENLEX_KEY_OPENAI: 'sk-test-openai' })
  t.after(() => { try { child.kill() } catch {} fs.rmSync(dataDir, { recursive: true, force: true }) })
  await waitUp(port, child)

  const r = await call(port, 'POST', '/api/providers/test', { provider: 'openai' })
  assert.strictEqual(r.status, 200)
  assert.strictEqual(r.body.ok, false)
  assert.strictEqual(r.body.error, 'provider test failed')
  const blob = JSON.stringify(r.body)
  assert.ok(!blob.includes('ECONNREFUSED 127.0.0.1'), `leaked raw connection error: ${blob}`)
  assert.ok(!blob.includes('fetch failed'), `leaked raw err.message: ${blob}`)
  if (r.body.code != null) assert.match(String(r.body.code), /^[A-Z0-9_]{1,32}$/)
})
