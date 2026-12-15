"use strict"

/**
 * Fail-closed body handling for the readBody catch(()=>({})) sites in server.js
 * (item-334 residual). An oversized or invalid-JSON body must NOT silently
 * degrade to {} and continue mutating state: oversize -> 413, invalid JSON -> 400.
 *
 *   node --test test/readbody_failclosed.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

async function startServer(t) {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-body-'))
  const port = 22400 + Math.floor(Math.random() * 150)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_DATA_DIR: DATA, OPENLEX_DATA_DIR: DATA, LEXVAULT_SIDECAR_PORT: String(port), LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1', LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', OPENLEX_MONITORS: '0', LEXVAULT_KEEPALIVE: '1', OPENLEX_TRUSTED_ORIGINS: '' },
    stdio: 'ignore',
  })
  t.after(async () => { child.kill(); await new Promise((r) => setTimeout(r, 200)); fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
  const get = (p, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers }, (res) => {
      let raw = ''; res.on('data', (c) => { raw += c }); res.on('end', () => resolve({ status: res.statusCode, raw }))
    }); r.on('error', reject); r.end()
  })
  let up = false
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await get('/health')).status === 200 } catch { /* starting */ }
    if (!up) await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(up, 'engine started')
  // Pane headers: since main's POST hub-token gate, an unauthenticated POST
  // is refused 401 before the body is read — the pane shape reaches readBody,
  // which is the behaviour under test here.
  const post = (p, body, contentType = 'application/json') => new Promise((resolve, reject) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body))
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': contentType, 'Content-Length': buf.length, Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' } }, (resp) => {
      let raw = ''; resp.on('data', (c) => { raw += c }); resp.on('end', () => resolve({ status: resp.statusCode, raw }))
    })
    r.on('error', reject); r.write(buf); r.end()
  })
  return { port, post, DATA }
}

test('oversized body to a former catch(()=>({})) route is refused with 413', async (t) => {
  const { post } = await startServer(t)
  const big = Buffer.alloc(6 * 1024 * 1024, 0x61) // > 5MB default limit
  const r = await post('/api/config/workspace', big)
  assert.strictEqual(r.status, 413, `expected 413, got ${r.status} body=${String(r.raw).slice(0, 200)}`)
})

test('invalid JSON body to a former catch(()=>({})) route is refused with 400', async (t) => {
  const { post } = await startServer(t)
  const r = await post('/api/calendar/config', '{not json')
  assert.strictEqual(r.status, 400, `expected 400, got ${r.status} body=${String(r.raw).slice(0, 200)}`)
})

test('valid body to those routes still works (no false refusal)', async (t) => {
  const { post } = await startServer(t)
  const r = await post('/api/calendar/config', JSON.stringify({}))
  assert.strictEqual(r.status, 200, `expected 200, got ${r.status} body=${String(r.raw).slice(0, 200)}`)
})
