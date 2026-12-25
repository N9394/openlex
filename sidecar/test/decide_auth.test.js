"use strict"
/**
 * /api/decide* must not be readable or mutable by an unauthenticated local
 * caller: config, tasks, key, gowa and LLM-cost endpoints require a hub token
 * (or a same-origin pane). Regression guard for the P0 decide auth gap.
 *
 *   node --test test/decide_auth.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const http = require('http')

function startEngine(env) {
  const port = 19200 + Math.floor(Math.random() * 800)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-decide-auth-'))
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

test('unauthenticated GET /api/decide/config returns 401', async (t) => {
  const eng = startEngine({})
  t.after(() => { eng.child.kill(); fs.rmSync(eng.dataDir, { recursive: true, force: true }) })
  await waitUp(eng.port)
  const r = await call(eng.port, 'GET', '/api/decide/config')
  assert.strictEqual(r.status, 401, `expected 401, got ${r.status}: ${JSON.stringify(r)}`)
})

test('unauthenticated POST /api/decide/config returns 401', async (t) => {
  const eng = startEngine({})
  t.after(() => { eng.child.kill(); fs.rmSync(eng.dataDir, { recursive: true, force: true }) })
  await waitUp(eng.port)
  const r = await call(eng.port, 'POST', '/api/decide/config', { url: 'http://127.0.0.1:9999', model: 'x' })
  assert.strictEqual(r.status, 401, `expected 401, got ${r.status}: ${JSON.stringify(r)}`)
})

test('unauthenticated POST /api/decide/key returns 401', async (t) => {
  const eng = startEngine({})
  t.after(() => { eng.child.kill(); fs.rmSync(eng.dataDir, { recursive: true, force: true }) })
  await waitUp(eng.port)
  const r = await call(eng.port, 'POST', '/api/decide/key', { key: 'secret' })
  assert.strictEqual(r.status, 401, `expected 401, got ${r.status}: ${JSON.stringify(r)}`)
})

test('unauthenticated POST /api/decide/tasks returns 401', async (t) => {
  const eng = startEngine({})
  t.after(() => { eng.child.kill(); fs.rmSync(eng.dataDir, { recursive: true, force: true }) })
  await waitUp(eng.port)
  const r = await call(eng.port, 'POST', '/api/decide/tasks', { injection: true })
  assert.strictEqual(r.status, 401, `expected 401, got ${r.status}: ${JSON.stringify(r)}`)
})
