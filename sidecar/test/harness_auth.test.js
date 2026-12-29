"use strict"
/**
 * /api/harness* must not be readable or mutable by an unauthenticated local
 * caller: GET /api/harness and POST /api/harness/section require a hub token
 * (or a same-origin pane). Regression guard for the P0 auth gap.
 *
 *   node --test test/harness_auth.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const http = require('http')

function startEngine(env) {
  const port = 19100 + Math.floor(Math.random() * 800)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-harness-auth-'))
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_DATA_DIR: dataDir, LEXVAULT_SIDECAR_PORT: String(port), LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_LLM_URL_STRICT: '1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1', LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', OPENLEX_MONITORS: '0', LEXVAULT_KEEPALIVE: '1', ...env },
    stdio: 'ignore',
  })
  return { child, port, dataDir }
}

function call(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { 'Content-Type': 'application/json', ...(headers || {}) } }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, ...JSON.parse(raw) }) } catch { resolve({ status: res.statusCode, raw }) }
      })
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function waitUp(port) {
  for (let i = 0; i < 100; i++) {
    try { const r = await call(port, 'GET', '/health'); if (r.status === 200) return } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('engine did not start')
}

test('unauthenticated GET /api/harness returns 401', async (t) => {
  const eng = startEngine({})
  t.after(() => { eng.child.kill(); fs.rmSync(eng.dataDir, { recursive: true, force: true }) })
  await waitUp(eng.port)
  const r = await call(eng.port, 'GET', '/api/harness')
  assert.strictEqual(r.status, 401, `expected 401, got ${r.status}: ${JSON.stringify(r)}`)
})

test('unauthenticated POST /api/harness/section returns 401', async (t) => {
  const eng = startEngine({})
  t.after(() => { eng.child.kill(); fs.rmSync(eng.dataDir, { recursive: true, force: true }) })
  await waitUp(eng.port)
  const r = await call(eng.port, 'POST', '/api/harness/section', { section: 'hooks', value: {} })
  assert.strictEqual(r.status, 401, `expected 401, got ${r.status}: ${JSON.stringify(r)}`)
})
