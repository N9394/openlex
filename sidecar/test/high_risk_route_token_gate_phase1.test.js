"use strict"
/**
 * Phase-1 token gate regression for the 5 highest-risk side-effect routes
 * (research/openlex-high-risk-route-gating-status-v3-2026-12-17.md).
 *
 * Proves for each route:
 *  - unauthenticated (no token) -> 401
 *  - wrong bearer token -> 401
 *  - valid hub token -> passes gate (NOT 401)
 * Also proves a same-origin pane request passes the gate (representative).
 *
 * Routes (POST):
 *  - /api/providers/key        (secret write)
 *  - /api/update/download      (network+disk; SSE)
 *  - /api/update/apply         (apply+restart; SSE)
 *  - /api/workspace/reveal     (OS open)
 *  - /api/workspace/open-ics   (disk+OS open)
 *
 *   node --test test/high_risk_route_token_gate_phase1.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-gate-phase1-'))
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
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* SSE or non-JSON */ }
  return { status: res.status, json, text, headers: res.headers }
}

async function waitForHealth() {
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) return } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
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
  await waitForHealth()
  token = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
  assert.match(token, /^[a-f0-9]{64}$/)

  // Seed a workspace so reveal/open-ics resolve against a known safe dir.
  const ws = path.join(DATA, 'workspace')
  fs.mkdirSync(ws, { recursive: true })
  const seeded = await post('/api/config/workspace', { path: ws }, { Authorization: `Bearer ${token}` })
  assert.strictEqual(seeded.status, 200, `workspace seed failed: ${seeded.text}`)
})

test.after(() => {
  if (child && !child.killed) child.kill('SIGTERM')
  fs.rmSync(DATA, { recursive: true, force: true })
})

const WRONG = { Authorization: `Bearer ${'0'.repeat(64)}` }
const AUTH = () => ({ Authorization: `Bearer ${token}` })
const PANE = () => ({ Origin: base, 'Sec-Fetch-Site': 'same-origin' })

async function assertGate(p, body, { pastGate }) {
  // 401 without token
  const noCred = await post(p, body, {})
  assert.strictEqual(noCred.status, 401, `${p} no-cred: expected 401, got ${noCred.status}: ${noCred.text}`)

  // 401 with wrong bearer
  const wrong = await post(p, body, WRONG)
  assert.strictEqual(wrong.status, 401, `${p} wrong-bearer: expected 401, got ${wrong.status}: ${wrong.text}`)

  // past gate with valid hub token (NOT 401)
  const authed = await post(p, body, AUTH())
  assert.notStrictEqual(authed.status, 401, `${p} valid-token must pass gate, got 401: ${authed.text}`)
  await pastGate(authed, 'valid-token')

  // past gate as same-origin pane (NOT 401)
  const pane = await post(p, body, PANE())
  assert.notStrictEqual(pane.status, 401, `${p} pane-request must pass gate, got 401: ${pane.text}`)
  await pastGate(pane, 'pane')
}

test('POST /api/providers/key is gated (secret write)', async () => {
  await assertGate('/api/providers/key', { provider: 'openai', key: '' }, {
    pastGate: (r, phase) => {
      // Handler ran: unknown provider would be 400, known provider delete returns 200.
      assert.strictEqual(r.status, 200, `providers/key (${phase}) expected 200 past gate, got ${r.status}: ${r.text}`)
      assert.strictEqual(r.json?.ok, true)
      assert.strictEqual(r.json?.provider, 'openai')
    },
  })
})

test('POST /api/update/download is gated (network+disk SSE)', async () => {
  await assertGate('/api/update/download', {}, {
    pastGate: (r, phase) => {
      // Handler ran past gate and returned SSE. Without a license token it errors
      // inside the handler (SSE error event) — but it must NOT be 401.
      assert.strictEqual(r.status, 200, `update/download (${phase}) expected 200 SSE past gate, got ${r.status}: ${r.text}`)
      const ct = String(r.headers.get('content-type') || '')
      assert.match(ct, /text\/event-stream/, `update/download (${phase}) should be SSE, got ${ct}`)
      assert.match(r.text, /event: error|data: \{/, `update/download (${phase}) should emit SSE payload`)
      assert.doesNotMatch(r.text, /hub token required/)
    },
  })
})

test('POST /api/update/apply is gated (apply+restart SSE)', async () => {
  await assertGate('/api/update/apply', {}, {
    pastGate: (r, phase) => {
      // Handler ran past gate. No pending artifact => SSE error, no restart scheduled.
      assert.strictEqual(r.status, 200, `update/apply (${phase}) expected 200 SSE past gate, got ${r.status}: ${r.text}`)
      const ct = String(r.headers.get('content-type') || '')
      assert.match(ct, /text\/event-stream/, `update/apply (${phase}) should be SSE, got ${ct}`)
      assert.match(r.text, /no downloaded update|error/, `update/apply (${phase}) should report no pending update`)
      assert.doesNotMatch(r.text, /hub token required/)
    },
  })
})

test('POST /api/workspace/reveal is gated (OS open side effect)', async () => {
  // Safe past-gate proof: handler returns 200 JSON after resolving path.
  // On Linux it attempts execFile('explorer.exe', ...) which is not present;
  // the callback ignores errors and the response is already sent.
  const ws = path.join(DATA, 'workspace')
  await assertGate('/api/workspace/reveal', { path: ws }, {
    pastGate: (r, phase) => {
      assert.strictEqual(r.status, 200, `workspace/reveal (${phase}) expected 200 past gate, got ${r.status}: ${r.text}`)
      assert.strictEqual(r.json?.ok, true, `workspace/reveal (${phase}) expected ok:true`)
    },
  })
})

test('POST /api/workspace/open-ics is gated (disk+OS open side effect)', async () => {
  // Safe past-gate proof: a non-.ics path makes calendar.openICS throw before
  // any OS open, so the handler returns 400. That proves the request passed
  // the auth gate (a gated request would be 401).
  await assertGate('/api/workspace/open-ics', { path: 'note.txt' }, {
    pastGate: (r, phase) => {
      assert.strictEqual(r.status, 400, `workspace/open-ics (${phase}) expected 400 past gate (not .ics), got ${r.status}: ${r.text}`)
      assert.match(String(r.json?.error || ''), /not an \.ics file|only \.ics calendar files/i)
    },
  })
})
