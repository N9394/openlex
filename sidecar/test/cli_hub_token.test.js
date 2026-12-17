"use strict"
/**
 * The terminal client must send the hub token on ordinary API calls.
 * `bin/client.js` `request()` is the single HTTP primitive shared by the
 * `openlex` CLI and the TUI; since 01641d8 every POST /api/* without a
 * pane origin or a valid Bearer is refused 401. Polar's caller map
 * (state/results/8dc5b5935bef.md @68327c3) showed request() sent no
 * Authorization, which would 401 every CLI/TUI POST. The fix (read
 * ~/.lexvault/run/hub.token per request, send Bearer) is on main but
 * was untested on the client side — this test pins it against a real
 * spawned engine on a throwaway DATA dir.
 *
 *   node --test test/cli_hub_token.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-clitoken-'))
// bin/client.js resolves DATA_DIR at require time — set env before loading it.
process.env.OPENLEX_DATA_DIR = DATA
process.env.LEXVAULT_DATA_DIR = DATA
const client = require('../bin/client')

let child = null
let base = ''
let tokenPath = ''
let token = ''

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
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
  tokenPath = path.join(DATA, 'run', 'hub.token')
  const deadline = Date.now() + 30000
  for (;;) {
    let up = false
    try {
      up = (await fetch(`${base}/health`)).ok && fs.existsSync(regPath) && fs.existsSync(tokenPath)
    } catch { /* not up yet */ }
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

test('client.request POST to a gated route passes with no explicit auth headers', async () => {
  const r = await client.request('POST', '/api/policy', { rule: { mode: 'local-only' } })
  assert.ok(r && typeof r === 'object', `expected a resolved JSON body, got ${r}`)
})

test('control: a raw POST without Bearer is refused 401', async () => {
  const res = await fetch(`${base}/api/policy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rule: { mode: 'local-only' } }),
  })
  assert.strictEqual(res.status, 401)
})

test('the client reads hub.token per request (a rotated token still passes)', async () => {
  const rotated = crypto.randomBytes(32).toString('hex')
  try {
    fs.writeFileSync(tokenPath, rotated)
    const r = await client.request('POST', '/api/policy', { rule: { mode: 'local-only' } })
    assert.ok(r && typeof r === 'object', `expected a resolved JSON body, got ${r}`)
  } finally {
    fs.writeFileSync(tokenPath, token)
  }
})

test('an explicit wrong Bearer through the client is refused 401', async () => {
  await assert.rejects(
    client.request('POST', '/api/policy', { rule: { mode: 'local-only' } }, { headers: { Authorization: `Bearer ${'0'.repeat(64)}` } }),
    (err) => err.status === 401,
  )
})
