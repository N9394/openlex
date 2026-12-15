"use strict"
/**
 * Local API boundary: every POST needs the hub token unless it comes from
 * a pane in the browser (same-origin Origin + Sec-Fetch-Site). Reads (GET)
 * stay open to local programs. Boots a real engine on a throwaway data dir.
 *
 *   node --test test/local_api_auth.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-localapi-'))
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

async function post(p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

async function get(p) {
  const res = await fetch(`${base}${p}`)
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

test('a POST without the hub token is refused', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } })
  assert.strictEqual(r.status, 401, JSON.stringify(r.json))
})

test('a POST with a wrong token is refused', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } }, { Authorization: `Bearer ${'0'.repeat(64)}` })
  assert.strictEqual(r.status, 401)
})

test('a POST with the hub token passes the gate', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } }, { Authorization: `Bearer ${token}` })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
})

test('a pane request (same-origin browser headers) needs no token', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } }, {
    Origin: base,
    'Sec-Fetch-Site': 'same-origin',
  })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
})

test('answering a permission prompt needs the token', async () => {
  const denied = await post('/api/permissions/answer', { id: 'no-such-request', decision: 'allow' })
  assert.strictEqual(denied.status, 401)
  const ok = await post('/api/permissions/answer', { id: 'no-such-request', decision: 'allow' }, { Authorization: `Bearer ${token}` })
  assert.strictEqual(ok.status, 404, 'past the gate, unknown request id')
})

test('editing permission rules needs the token', async () => {
  // GET /api/permissions (describe) is the unauthenticated read-back oracle:
  // the valid add must show there, and refused deny/remove attempts must
  // leave it byte-for-byte the same user layer.
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const added = await post('/api/permissions/rules', { action: 'allow', pattern: 'write_file' }, auth)
  assert.strictEqual(added.status, 200, JSON.stringify(added.json))
  assert.deepStrictEqual(added.json.user.allow, ['write_file'])
  const before = await get('/api/permissions')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.deepStrictEqual(before.json.user, added.json.user)
  for (const headers of [{}, wrong]) {
    const denied = await post('/api/permissions/rules', { action: 'deny', pattern: 'write_file' }, headers)
    assert.strictEqual(denied.status, 401, JSON.stringify(denied.json))
    const removed = await post('/api/permissions/rules', { action: 'remove', pattern: 'write_file' }, headers)
    assert.strictEqual(removed.status, 401, JSON.stringify(removed.json))
  }
  const after = await get('/api/permissions')
  assert.strictEqual(after.status, 200)
  assert.deepStrictEqual(after.json.user, before.json.user, 'GET describe unchanged after refused deny/remove attempts')
})

test('changing the redaction settings needs the token', async () => {
  // GET /api/redaction is the unauthenticated read-back oracle: seeded
  // check=true must survive refused attempts to switch it off.
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seeded = await post('/api/redaction/settings', { check: true }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  assert.strictEqual(seeded.json.settings.check, true)
  const before = await get('/api/redaction')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(before.json.settings.check, true)
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/redaction/settings', { check: false }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const after = await get('/api/redaction')
  assert.strictEqual(after.status, 200)
  assert.strictEqual(after.json.settings.check, true, 'redaction check still on after refused attempts')
  assert.deepStrictEqual(after.json.settings, before.json.settings)
})

test('a foreign Origin is refused before the token gate', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } }, {
    Origin: 'https://evil.example',
    'Sec-Fetch-Site': 'cross-site',
  })
  assert.strictEqual(r.status, 403)
})

test('the pane EventSource stream (GET, Sec-Fetch-Site but no Origin) is not token-gated', async () => {
  // Chromium sends no Origin header on same-origin EventSource GETs; the
  // pane's hub/events stream must still connect (UI audit regression).
  const ac = new AbortController()
  const res = await fetch(`${base}/api/hub/events`, { headers: { 'Sec-Fetch-Site': 'same-origin' }, signal: ac.signal })
  assert.strictEqual(res.status, 200)
  ac.abort()
  const denied = await fetch(`${base}/api/hub/events`, { signal: AbortSignal.timeout(5000) })
  assert.strictEqual(denied.status, 401, 'no pane metadata and no token stays refused')
})

test('reads (GET) stay open to local programs', async () => {
  const res = await fetch(`${base}/api/status`)
  assert.strictEqual(res.status, 200)
})
