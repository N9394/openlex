"use strict"
/**
 * 404 responses must not reflect the requested path (information disclosure).
 * Regression for: OPENLEX-404-PATH-REFLECTION-REGRESSION-GATE-V1.
 *
 *   node --test test/server_404.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

function call(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => resolve({ status: res.statusCode, raw, headers: res.headers }))
    })
    r.on('error', reject)
    r.end()
  })
}

test('404 response does not reflect requested path', async () => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-404-'))
  const port = 19850 + Math.floor(Math.random() * 150)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_DATA_DIR: DATA, OPENLEX_DATA_DIR: DATA, LEXVAULT_SIDECAR_PORT: String(port), LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1', LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', OPENLEX_MONITORS: '0', LEXVAULT_KEEPALIVE: '1', OPENLEX_TRUSTED_ORIGINS: '' },
    stdio: 'ignore',
  })
  try {
    let up = false
    for (let i = 0; i < 150 && !up; i++) {
      try { up = (await call(port, '/health')).status === 200 } catch { /* starting */ }
      if (!up) await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(up, 'engine started')

    const secretPath = '/api/does-not-exist-secret-probe'
    const res = await call(port, secretPath)
    assert.strictEqual(res.status, 404)
    const body = JSON.parse(res.raw)
    assert.strictEqual(body.error, 'not found')
    assert.strictEqual(Object.prototype.hasOwnProperty.call(body, 'path'), false, '404 body must not contain path key')
    assert.doesNotMatch(res.raw, /does-not-exist-secret-probe/, '404 body must not echo requested path')
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})
