"use strict"
/**
 * S6 (state/results/9c0c3002f738.md): POST /api/config/token must refuse a
 * no-credential local request before mutating the stored license token.
 * Real-engine spawn (request_guard.test.js / api_authz.test.js pattern).
 *
 * On 68327c3 the handler saved the token and returned 200 (no auth gate).
 * On current main the global POST /api/* hub-token gate (01641d8) returns
 * 401 before the handler runs; this pins the no-mutation invariant, with
 * a wrong-Bearer negative and a valid-hub-token positive control (the
 * route still works, and mutates, only with the token).
 *
 *   node --test test/api_authz_config_token.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

function post(port, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const r = http.request({
      host: '127.0.0.1', port, path: p, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
    }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => { let json = null; try { json = JSON.parse(raw) } catch {}; resolve({ status: res.statusCode, raw, json }) })
    })
    r.on('error', reject)
    r.end(data)
  })
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET' }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => { let json = null; try { json = JSON.parse(raw) } catch {}; resolve({ status: res.statusCode, raw, json }) })
    })
    r.on('error', reject)
    r.end()
  })
}

async function startEngine(t, DATA) {
  const port = 20100 + Math.floor(Math.random() * 150)
  const env = {
    ...process.env,
    LEXVAULT_DATA_DIR: DATA,
    OPENLEX_DATA_DIR: DATA,
    LEXVAULT_SIDECAR_PORT: String(port),
    LEXVAULT_LLM_URL: 'http://127.0.0.1:1',
    LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1',
    LEXVAULT_SIDECAR_CERT: '/nonexistent',
    LEXVAULT_SIDECAR_KEY: '/nonexistent',
    OPENLEX_MONITORS: '0',
    LEXVAULT_KEEPALIVE: '1',
    OPENLEX_TRUSTED_ORIGINS: '',
  }
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: 'ignore' })
  t.after(async () => {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  let up = false
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await get(port, '/health')).status === 200 } catch { /* starting */ }
    if (!up) await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(up, 'engine started')
  return { port }
}

test('S6 POST /api/config/token refuses no-credential local request and does not mutate token file', async (t) => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-s6-'))
  // Seed an existing token so "unchanged" is a strong no-mutation assertion
  // (on 68327c3 the handler overwrites this file before returning 200).
  const tokenPath = path.join(DATA, 'token')
  fs.writeFileSync(tokenPath, 'original-token-value', { mode: 0o600 })

  const { port } = await startEngine(t, DATA)

  const res = await post(port, '/api/config/token', { token: 'attacker-supplied-token' })
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}: ${res.raw}`)
  const after = fs.readFileSync(tokenPath, 'utf8')
  assert.strictEqual(after, 'original-token-value', 'license token file must not be mutated before auth')
})

test('S6 POST /api/config/token with a wrong Bearer is refused 401 and does not mutate', async (t) => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-s6w-'))
  const tokenPath = path.join(DATA, 'token')
  fs.writeFileSync(tokenPath, 'original-token-value', { mode: 0o600 })

  const { port } = await startEngine(t, DATA)

  const res = await post(port, '/api/config/token', { token: 'attacker-supplied-token' }, { Authorization: `Bearer ${'0'.repeat(64)}` })
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}: ${res.raw}`)
  assert.strictEqual(fs.readFileSync(tokenPath, 'utf8'), 'original-token-value', 'license token file must not be mutated')
})

test('S6 POST /api/config/token with the hub token succeeds and mutates only then', async (t) => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-s6v-'))
  const tokenPath = path.join(DATA, 'token')
  fs.writeFileSync(tokenPath, 'original-token-value', { mode: 0o600 })

  const { port } = await startEngine(t, DATA)
  const hub = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
  assert.match(hub, /^[a-f0-9]{64}$/)

  const res = await post(port, '/api/config/token', { token: 'valid-supplied-token' }, { Authorization: `Bearer ${hub}` })
  assert.strictEqual(res.status, 200, `expected 200, got ${res.status}: ${res.raw}`)
  assert.strictEqual(fs.readFileSync(tokenPath, 'utf8'), 'valid-supplied-token', 'authorized request must save the new token')
})
