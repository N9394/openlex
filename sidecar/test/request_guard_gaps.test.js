"use strict"
/**
 * Gap-fill regression tests for request_guard/readBody (companion to request_guard.test.js).
 * Covers: same-site without trusted Origin -> 403, invalid JSON body -> "invalid JSON" error.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const rg = require('../src/request_guard')

function req(headers, method = 'GET', url = '/api/status') {
  return { method, url, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) }
}

test('request_guard: same-site without trusted Origin -> 403', () => {
  const r = rg.check(req({ host: '127.0.0.1:18001', 'sec-fetch-site': 'same-site' }), { port: 18001 })
  assert.deepStrictEqual(r, { ok: false, status: 403, error: 'cross-site request refused' })
})

test('request_guard: cross-site without trusted Origin -> 403 (explicit)', () => {
  const r = rg.check(req({ host: '127.0.0.1:18001', 'sec-fetch-site': 'cross-site' }), { port: 18001 })
  assert.deepStrictEqual(r, { ok: false, status: 403, error: 'cross-site request refused' })
})

test('request_guard: trusted loopback origin allowed + explicit Origin is accepted', () => {
  const r = rg.check(req({ host: '127.0.0.1:18001', origin: 'http://localhost:18001' }), { port: 18001 })
  assert.deepStrictEqual(r, { ok: true })
})

// ── integration: invalid JSON body rejected ─────────────────────────────

function startEngine(env) {
  const port = 27000 + Math.floor(Math.random() * 800)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_LLM_URL: 'http://127.0.0.1:1',
      LEXVAULT_LLM_URL_STRICT: '1',
      LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1',
      LEXVAULT_SIDECAR_CERT: '/nonexistent',
      LEXVAULT_SIDECAR_KEY: '/nonexistent',
      OPENLEX_MONITORS: '0',
      LEXVAULT_KEEPALIVE: '1',
      ...env,
    },
    stdio: 'ignore',
  })
  return { child, port, dataDir: env.LEXVAULT_DATA_DIR }
}

function rawRequest(port, { method = 'GET', p = '/', headers = {}, body = null, tokenPath = null } = {}) {
  const h = { ...headers }
  if (body && !h['Content-Type'] && !h['content-type']) h['Content-Type'] = 'application/json'
  if (tokenPath) { try { h.Authorization = `Bearer ${fs.readFileSync(tokenPath, 'utf8').trim()}` } catch { /* */ } }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: h }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(raw) } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, json })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function waitUp(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await rawRequest(port, { method: 'GET', p: '/health', headers: { Host: `127.0.0.1:${port}` } })
      if (r.status === 200) return
    } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('engine did not start')
}

test('integration: invalid JSON body is rejected with "invalid JSON"', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rg-json-'))
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
  const eng = startEngine({ LEXVAULT_DATA_DIR: dataDir })
  t.after(() => eng.child.kill())
  await waitUp(eng.port)
  const tokenPath = path.join(dataDir, 'run', 'hub.token')

  const bad = await rawRequest(eng.port, {
    method: 'POST',
    p: '/api/providers/retention',
    headers: { Host: `127.0.0.1:${eng.port}`, 'Content-Type': 'application/json' },
    body: '{not json',
    tokenPath,
  })
  const msg = (bad.json && (bad.json.error || bad.json.message)) || bad.raw || ''
  assert.match(String(msg), /invalid JSON/i)
})
