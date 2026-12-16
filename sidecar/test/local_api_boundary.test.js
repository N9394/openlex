"use strict"
/**
 * Local API boundary (P0 security audit slice, a6fc3206f40f).
 * Enumerates listeners and pins: 127.0.0.1-only binding, the request guard
 * (host/origin/fetch-metadata), hub-token gating of writes (POST /api/* —
 * see local_api_auth.test.js), CORS, path traversal + symlink escape, and
 * request size limits. Offline; spawns the engine on a temp port with fake
 * model/qdrant endpoints.
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const ROOT = path.join(__dirname, '..', '..')
const ADDIN = path.join(ROOT, 'add-in')
const guard = require('../src/request_guard')

function call(port, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const b = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(b ? { 'Content-Length': b.length, 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, raw, headers: res.headers }))
    })
    r.on('error', reject)
    if (b) r.write(b)
    r.end()
  })
}

async function startEngine(extraEnv = {}) {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-api-boundary-'))
  const port = 19850 + Math.floor(Math.random() * 150)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_DATA_DIR: DATA, OPENLEX_DATA_DIR: DATA, LEXVAULT_SIDECAR_PORT: String(port), LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1', LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', OPENLEX_MONITORS: '0', LEXVAULT_KEEPALIVE: '1', OPENLEX_TRUSTED_ORIGINS: '', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let up = false
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await call(port, '/health')).status === 200 } catch { /* starting */ }
    if (!up) await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(up, 'engine started')
  return { port, child, DATA, stop: async () => { child.kill(); await new Promise((r) => setTimeout(r, 200)); fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) } }
}

test('listener enumeration (source): engine binds 127.0.0.1; oauth loopback binds 127.0.0.1', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  assert.match(serverSrc, /server\.listen\(config\.PORT,\s*'127\.0\.0\.1'/, 'engine must bind loopback only')
  const oauthSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'connectors', 'oauth.js'), 'utf8')
  assert.match(oauthSrc, /server\.listen\(0,\s*'127\.0\.0\.1'/, 'oauth callback must bind loopback only')
  const supSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'electron', 'sidecars', 'supervisor.js'), 'utf8')
  assert.match(supSrc, /listen\(PORTS\.llm,\s*'127\.0\.0\.1'/, 'desktop llm proxy must bind loopback only')
})

test('GET /api reads require the hub token; the hub token is never issued in a response', async () => {
  const e = await startEngine()
  try {
    const token = fs.readFileSync(path.join(e.DATA, 'run', 'hub.token'), 'utf8').trim()
    const noAuth = await call(e.port, '/api/status')
    assert.strictEqual(noAuth.status, 401, 'unauthenticated GET /api is gated')
    const withBogus = await call(e.port, '/api/status', { headers: { Authorization: 'Bearer nope' } })
    assert.strictEqual(withBogus.status, 401, 'wrong token is refused')
    const ok = await call(e.port, '/api/status', { headers: { Authorization: `Bearer ${token}` } })
    assert.strictEqual(ok.status, 200)
    assert.doesNotMatch(ok.raw, /"token"\s*:/)
  } finally { await e.stop() }
})

test('CORS: only allowed origin reflected; disallowed origin refused; no wildcard', async () => {
  const e = await startEngine()
  try {
    const bad = await call(e.port, '/api/status', { headers: { Origin: 'https://evil.example' } })
    assert.strictEqual(bad.status, 403)
    assert.strictEqual(bad.headers['access-control-allow-origin'], undefined)
    const preflightBad = await call(e.port, '/api/status', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } })
    assert.strictEqual(preflightBad.status, 403)
    const good = await call(e.port, '/api/status', { headers: { Origin: `http://127.0.0.1:${e.port}`, 'Sec-Fetch-Site': 'same-origin' } })
    assert.strictEqual(good.status, 200)
    assert.strictEqual(good.headers['access-control-allow-origin'], `http://127.0.0.1:${e.port}`)
    assert.notStrictEqual(good.headers['access-control-allow-origin'], '*')
  } finally { await e.stop() }
})

test('static path traversal is refused', async () => {
  const e = await startEngine()
  try {
    for (const p of [
      '/assets/../../sidecar/src/config.js',
      '/assets/%2e%2e/%2e%2e/sidecar/src/config.js',
      '/taskpane/../taskpane.html/../../sidecar/src/config.js',
      '/assets/../../../etc/passwd',
    ]) {
      const r = await call(e.port, p)
      assert.notStrictEqual(r.status, 200, `traversal must not be served: ${p}`)
      assert.doesNotMatch(r.raw, /LEXVAULT|QDRANT|addEventListener\("DOMContentLoaded"/, p)
    }
  } finally { await e.stop() }
})

test('static symlink escape is refused', async () => {
  const link = path.join(ADDIN, 'assets', '_boundary_leak_link.txt')
  const target = path.join(ROOT, 'sidecar', 'package.json')
  try { fs.rmSync(link, { force: true }) } catch { /* */ }
  fs.symlinkSync(target, link)
  const e = await startEngine()
  try {
    const r = await call(e.port, '/assets/_boundary_leak_link.txt')
    assert.notStrictEqual(r.status, 200, 'symlink pointing outside add-in root must not be served')
    assert.strictEqual(r.status, 403)
    assert.doesNotMatch(r.raw, /"name"\s*:\s*"openlex-sidecar"/)
  } finally {
    await e.stop()
    try { fs.rmSync(link, { force: true }) } catch { /* */ }
  }
})

test('request body size limit is enforced', async () => {
  const e = await startEngine()
  try {
    // Send the hub token: without it the POST gate answers 401 before the
    // body is read (local_api_auth.test.js), which would mask the size check.
    // With the token the request reaches body reading and must be refused.
    let token = ''
    for (let i = 0; i < 50 && !token; i++) {
      try { token = fs.readFileSync(path.join(e.DATA, 'run', 'hub.token'), 'utf8').trim() } catch { /* engine writes it on boot */ }
      if (!token) await new Promise((r) => setTimeout(r, 40))
    }
    assert.match(token, /^[a-f0-9]{64}$/, 'hub token file exists in the engine data dir')
    const big = 'x'.repeat(6 * 1024 * 1024)
    let r
    try {
      r = await call(e.port, '/api/policy', { method: 'POST', body: { a: big }, headers: { Authorization: `Bearer ${token}` } })
    } catch (err) {
      // Server may destroy the oversized connection before a response is flushed.
      assert.match(String(err.code || err.message), /ECONNRESET|EPIPE|body too large/i)
      return
    }
    assert.notStrictEqual(r.status, 200)
    assert.match(r.raw, /too large|body/i)
  } finally { await e.stop() }
})
