"use strict"
/**
 * Secret-bearing config writes (census b5fc14a2): the pane-origin check is a
 * browser boundary, not auth. Replacing the saved login token, writing source
 * API keys and loosening the default policy must be gated; first-run pane
 * setup and pane policy edits must keep working.
 *
 *   node --test test/secret_writes.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-secretwrites-'))
let child = null
let base = ''
let token = ''

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

// What any local process can send: the pane's own origin plus fetch metadata.
function paneHeaders() {
  return { Origin: base, 'Sec-Fetch-Site': 'same-origin' }
}

function hubHeaders() {
  return { Authorization: `Bearer ${token}` }
}

async function post(p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

test.before(async () => {
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      OPENLEX_MONITORS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
  token = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
  assert.match(token, /^[a-f0-9]{64}$/)
})

test.after(() => {
  if (child) child.kill('SIGTERM')
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('pane may paste the first login token, but not replace a saved one', async () => {
  const first = await post('/api/config/token', { token: 'first-login-token' }, paneHeaders())
  assert.strictEqual(first.status, 200, JSON.stringify(first.json))
  const second = await post('/api/config/token', { token: 'replacement' }, paneHeaders())
  assert.strictEqual(second.status, 401)
})

test('hub token may replace the saved login token', async () => {
  const res = await post('/api/config/token', { token: 'replacement' }, hubHeaders())
  assert.strictEqual(res.status, 200, JSON.stringify(res.json))
})

test('source API key writes need the hub token, pane headers included', async () => {
  const denied = await post('/api/sources/key', { name: 'test-source', key: 'sk-test' }, paneHeaders())
  assert.strictEqual(denied.status, 401)
  const allowed = await post('/api/sources/key', { name: 'test-source', key: 'sk-test' }, hubHeaders())
  assert.notStrictEqual(allowed.status, 401, JSON.stringify(allowed.json))
})

test('default policy loosening is pane-only; tightening with the hub token still works', async () => {
  // Hub token is not enough to loosen the default rule.
  const denied = await post('/api/policy', { rule: { mode: 'allow-list' } }, hubHeaders())
  assert.strictEqual(denied.status, 403)
  // The pane keeps its settings screen working.
  const pane = await post('/api/policy', { rule: { mode: 'allow-list' } }, paneHeaders())
  assert.strictEqual(pane.status, 200, JSON.stringify(pane.json))
  // Tightening back is not a loosening: the hub token may do it.
  const tightened = await post('/api/policy', { rule: { mode: 'local-only' } }, hubHeaders())
  assert.strictEqual(tightened.status, 200, JSON.stringify(tightened.json))
})

test('policy writes without token or pane stay unauthorized', async () => {
  const res = await post('/api/policy', { rule: { mode: 'allow-list' } })
  assert.strictEqual(res.status, 401)
})
