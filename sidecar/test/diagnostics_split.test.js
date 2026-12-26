"use strict"
/**
 * Diagnostics split (owner item 16, census T2): /api/status liveness is
 * booleans only, detail needs the hub token or loopback with the bypass on;
 * /api/hub/info detail is token-only (no forged Sec-Fetch-Site bypass).
 *
 *   node --test test/diagnostics_split.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-diagsplit-'))
process.env.LEXVAULT_DATA_DIR = DATA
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

async function get(p, headers = {}) {
  const res = await fetch(`${base}${p}`, { headers })
  return { status: res.status, json: await res.json().catch(() => null) }
}

const forgedPane = () => ({ 'Sec-Fetch-Site': 'same-origin' })

test.before(async () => {
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      OPENLEX_MONITORS: '0',
      OPENLEX_DIAG_LOCAL_BYPASS: '0',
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
})

test.after(() => {
  if (child) child.kill('SIGTERM')
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('/api/status without a token: booleans only, no model name/path/license/pack count', async () => {
  const { status, json } = await get('/api/status')
  assert.strictEqual(status, 200)
  assert.strictEqual(typeof json.model.loaded, 'boolean')
  assert.strictEqual(typeof json.model.local, 'boolean')
  assert.strictEqual(typeof json.licenseOk, 'boolean')
  assert.strictEqual(typeof json.packsInstalled, 'boolean')
  assert.deepStrictEqual(Object.keys(json).sort(), ['licenseOk', 'model', 'packsInstalled'])
  assert.deepStrictEqual(Object.keys(json.model).sort(), ['loaded', 'local'])
})

test('/api/status with the hub token still returns the detail', async () => {
  const { status, json } = await get('/api/status', { Authorization: `Bearer ${token}` })
  assert.strictEqual(status, 200)
  assert.ok(json.model.name, 'model name present')
  assert.ok('modelFile' in json, 'model file present')
  assert.strictEqual(typeof json.packs, 'number')
  assert.ok(json.license && typeof json.license === 'object')
})

test('/api/hub/info rejects a forged Sec-Fetch-Site header', async () => {
  const { status } = await get('/api/hub/info', forgedPane())
  assert.strictEqual(status, 401)
})

test('/api/hub/info with the hub token returns version and peers', async () => {
  const { status, json } = await get('/api/hub/info', { Authorization: `Bearer ${token}` })
  assert.strictEqual(status, 200)
  assert.ok(json.version)
  assert.ok(json.peers && typeof json.peers === 'object')
})

test('/api/hub/ping is a boolean liveness (no version/model/peer detail) and rejects forged pane without Origin (3A)', async () => {
  const forged = await get('/api/hub/ping', forgedPane())
  assert.strictEqual(forged.status, 401)
  const { status, json } = await get('/api/hub/ping', { Authorization: `Bearer ${token}` })
  assert.strictEqual(status, 200)
  assert.deepStrictEqual(Object.keys(json), ['app'])
  assert.strictEqual(typeof json.app, 'boolean')
})

test('diagnosticsAllowed: loopback by default, token always, bypass=0 forces the token', () => {
  const { diagnosticsAllowed } = require('../src/diagnostics_gate')
  const loopback = { socket: { remoteAddress: '127.0.0.1' }, headers: {} }
  const remote = { socket: { remoteAddress: '203.0.113.9' }, headers: {} }
  const saved = process.env.OPENLEX_DIAG_LOCAL_BYPASS
  delete process.env.OPENLEX_DIAG_LOCAL_BYPASS
  assert.strictEqual(diagnosticsAllowed(loopback), true)
  assert.strictEqual(diagnosticsAllowed(remote), false)
  process.env.OPENLEX_DIAG_LOCAL_BYPASS = '0'
  assert.strictEqual(diagnosticsAllowed(loopback), false)
  assert.strictEqual(diagnosticsAllowed({ ...loopback, headers: { authorization: `Bearer ${token}` } }), true)
  if (saved === undefined) delete process.env.OPENLEX_DIAG_LOCAL_BYPASS
  else process.env.OPENLEX_DIAG_LOCAL_BYPASS = saved
})
