"use strict"
/**
 * Hub GET auth: same-origin Sec-Fetch-Site bypass removed (owner decision 3A).
 *
 * Policy (desired): GET and POST /api/hub/* require a trusted pane Origin
 * (isPaneRequest) OR a valid bearer hub token. The former GET-only bypass that
 * accepted Sec-Fetch-Site: same-origin without Origin and without bearer is
 * removed. A local non-pane process must not reach /api/hub/* by spoofing
 * Sec-Fetch-Site alone.
 *
 * Task: a11119b7b8e3 (OPENLEX-3A-HUB-GET-BEARER-V1)
 *   node --test sidecar/test/hub_sec_fetch_bypass_invariant.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const serverPath = path.join(__dirname, '..', 'src', 'server.js')
const serverSrc = fs.readFileSync(serverPath, 'utf8')

function lineOf(src, needle) {
  const idx = src.indexOf(needle)
  assert.notStrictEqual(idx, -1, `expected to find: ${needle}`)
  return src.slice(0, idx).split('\n').length
}

test('source invariant: hub GET same-origin Sec-Fetch-Site bypass is removed (owner 3A)', () => {
  const gateNeedle = "if (p.startsWith('/api/hub/')) {"
  const paneNeedle = 'const pane = isPaneRequest(req)'
  const tokenNeedle = "if (!pane && !hub.tokenOk(req)) return sendJson(res, 401, { error: 'hub token required' })"

  const gateLine = lineOf(serverSrc, gateNeedle)
  const paneLine = lineOf(serverSrc, paneNeedle)
  const tokenLine = lineOf(serverSrc, tokenNeedle)

  assert.ok(gateLine < paneLine && paneLine < tokenLine,
    `expected hub gate ordering gate<pane<token, got ${gateLine},${paneLine},${tokenLine}`)
  assert.strictEqual(paneLine, gateLine + 1, `pane line should follow gate: gate=${gateLine} pane=${paneLine}`)
  assert.strictEqual(tokenLine, gateLine + 2, `token line should follow pane: gate=${gateLine} token=${tokenLine}`)

  // The removed bypass must not reappear.
  assert.doesNotMatch(serverSrc, /req\.method\s*===\s*'GET'\s*&&\s*String\(req\.headers\['sec-fetch-site'\]/,
    'GET-only Sec-Fetch-Site same-origin bypass must not exist')
  // Pane classification for hub must be the strong isPaneRequest only.
  const hubBlock = serverSrc.slice(serverSrc.indexOf(gateNeedle), serverSrc.indexOf(gateNeedle) + 400)
  assert.match(hubBlock, /const pane = isPaneRequest\(req\)/, 'hub pane must be isPaneRequest(req) only')
  assert.doesNotMatch(hubBlock, /sec-fetch-site/, 'hub gate must not special-case Sec-Fetch-Site')
})

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-hub-get-bearer-'))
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

test.before(async () => {
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  const env = {
    ...process.env,
    LEXVAULT_DATA_DIR: DATA,
    OPENLEX_DATA_DIR: DATA,
    LEXVAULT_SIDECAR_PORT: String(port),
    OPENLEX_MONITORS: '0',
  }
  delete env.LEXVAULT_SIDECAR_CERT
  delete env.LEXVAULT_SIDECAR_KEY
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: 'ignore' })
  const regPath = path.join(DATA, 'run', 'sidecar.json')
  const tokenPath = path.join(DATA, 'run', 'hub.token')
  const deadline = Date.now() + 30000
  for (;;) {
    let up = false
    try { up = (await fetch(`${base}/health`)).ok && fs.existsSync(regPath) && fs.existsSync(tokenPath) } catch { /* not up yet */ }
    if (up) break
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
  token = fs.readFileSync(tokenPath, 'utf8').trim()
  assert.match(token, /^[a-f0-9]{64}$/)
})

test.after(() => {
  if (child) child.kill('SIGTERM')
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('GET /api/hub/info without bearer is rejected even with spoofed Sec-Fetch-Site same-origin (owner 3A)', async () => {
  const res = await fetch(`${base}/api/hub/info`, {
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  })
  assert.strictEqual(res.status, 401)
  const body = await res.json()
  assert.strictEqual(body.error, 'hub token required')
})

test('GET /api/hub/events without bearer is rejected even with spoofed Sec-Fetch-Site same-origin (owner 3A)', async () => {
  const res = await fetch(`${base}/api/hub/events`, {
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  })
  assert.strictEqual(res.status, 401)
})

test('GET /api/hub/info with valid bearer is accepted', async () => {
  const res = await fetch(`${base}/api/hub/info`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.strictEqual(res.status, 200)
  const body = await res.json()
  assert.equal(typeof body.version, 'string')
  assert.ok(body.peers && typeof body.peers === 'object')
})

test('GET /api/hub/info with trusted pane Origin + same-origin is accepted (no regression for real pane)', async () => {
  const res = await fetch(`${base}/api/hub/info`, {
    headers: {
      Origin: base,
      'Sec-Fetch-Site': 'same-origin',
    },
  })
  assert.strictEqual(res.status, 200)
  const body = await res.json()
  assert.equal(typeof body.version, 'string')
})

test('POST /api/hub/ack without bearer and no pane Origin is rejected (no regression)', async () => {
  const res = await fetch(`${base}/api/hub/ack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ id: 'x' }),
  })
  assert.strictEqual(res.status, 401)
})

test('POST /api/hub/ack with valid bearer is accepted', async () => {
  const res = await fetch(`${base}/api/hub/ack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ id: 'nonexistent' }),
  })
  assert.strictEqual(res.status, 200)
  const body = await res.json()
  assert.strictEqual(body.ok, true)
})

test('non-hub route without bearer is still rejected (no regression to global POST gate)', async () => {
  const res = await fetch(`${base}/api/policy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rule: { mode: 'local-only' } }),
  })
  assert.strictEqual(res.status, 401)
})
