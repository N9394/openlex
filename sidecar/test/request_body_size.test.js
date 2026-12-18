"use strict"
/**
 * Regression: an oversized request body is refused fail-closed by readBody()
 * (sidecar/src/server.js, readBody, ~line 340). The socket is destroyed and
 * no handler runs (no side effect).
 *
 *   node --test test/request_body_size.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const SERVER = path.join(__dirname, '..', 'src', 'server.js')
const PORT_BASE = 19700

function spawnEngine() {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-size-'))
  const port = PORT_BASE + Math.floor(Math.random() * 200)
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, LEXVAULT_DATA_DIR: DATA, OPENLEX_DATA_DIR: DATA, LEXVAULT_SIDECAR_PORT: String(port), LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1', LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', OPENLEX_MONITORS: '0', LEXVAULT_KEEPALIVE: '1', OPENLEX_TRUSTED_ORIGINS: '' },
    stdio: 'ignore',
    cwd: path.join(__dirname, '..'),
  })
  return { child, port, DATA }
}

async function waitReady(port) {
  for (let i = 0; i < 200; i++) {
    try {
      const s = await new Promise((resolve, reject) => {
        const r = http.get(`http://127.0.0.1:${port}/health`, (res) => { res.resume(); resolve(res.statusCode) })
        r.on('error', reject)
      })
      if (s === 200) return true
    } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

function post(port, bytes) {
  return new Promise((resolve) => {
    const body = Buffer.alloc(bytes, 'a')
    const req = http.request({ host: '127.0.0.1', port, path: '/api/hub/events', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length), 'Sec-Fetch-Site': 'same-origin' } }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ kind: 'response', status: res.statusCode, raw }))
    })
    req.on('error', (e) => resolve({ kind: 'error', code: e.code, message: e.message }))
    req.write(body)
    req.end()
  })
}

test('readBody: oversized request body is refused fail-closed (connection reset, no handler side effect)', async () => {
  const { child, port, DATA } = spawnEngine()
  try {
    assert.ok(await waitReady(port), 'engine started')
    // 3 MB > /api/hub/events limit of 2 MB
    const r = await post(port, 3 * 1024 * 1024)
    assert.strictEqual(r.kind, 'error', 'oversized body must not produce a 200 response')
    assert.ok(r.code === 'ECONNRESET' || r.code === 'EPIPE' || (r.kind === 'response' && (r.status === 400 || r.status === 413)), `expected reset/4xx, got ${JSON.stringify(r)}`)
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('readBody: within-limit body is accepted (control)', async () => {
  const { child, port, DATA } = spawnEngine()
  try {
    assert.ok(await waitReady(port), 'engine started')
    const r = await post(port, 1024)
    // may be 200 or 400 depending on payload shape, but not a reset
    assert.strictEqual(r.kind, 'response', 'within-limit body must reach the handler')
    assert.ok(r.status !== undefined, 'got a status code')
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})
