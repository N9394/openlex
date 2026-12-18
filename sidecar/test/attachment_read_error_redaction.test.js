"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

function startEngine(env) {
  const port = 19000 + Math.floor(Math.random() * 800)
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_SIDECAR_PORT: String(port), LEXVAULT_LLM_URL: 'http://127.0.0.1:1', LEXVAULT_LLM_URL_STRICT: '1', LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1', LEXVAULT_SIDECAR_CERT: '/nonexistent', LEXVAULT_SIDECAR_KEY: '/nonexistent', OPENLEX_MONITORS: '0', LEXVAULT_KEEPALIVE: '1', ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  return { child, port }
}
function call(port, method, p, body) {
  return new Promise((resolve, reject) => {
    const b = body ? JSON.stringify(body) : null
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: b ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) } : {} }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(raw) }) } catch { resolve({ status: res.statusCode, raw }) } })
    })
    req.on('error', reject)
    if (b) req.write(b)
    req.end()
  })
}
async function waitUp(port, child) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode != null) throw new Error('engine exited early')
    try { const r = await call(port, 'GET', '/health'); if (r.status === 200) return } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('engine did not start')
}

test('GET attachment nonexistent valid id does not leak abs path (P1)', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-att-'))
  const { child, port } = startEngine({ LEXVAULT_DATA_DIR: dataDir })
  t.after(() => { try { child.kill() } catch {} fs.rmSync(dataDir, { recursive: true, force: true }) })
  await waitUp(port, child)
  const r = await call(port, 'GET', '/api/document/attachment?id=att_0000000000000001')
  assert.strictEqual(r.status, 404)
  assert.strictEqual(r.body.error, 'attachment not found')
  const blob = JSON.stringify(r.body)
  assert.ok(!blob.includes(dataDir), `leaked dataDir path: ${blob}`)
  assert.ok(!blob.includes('ENOENT'), `leaked ENOENT: ${blob}`)
  assert.ok(!blob.includes('/attachments/'), `leaked attachment path: ${blob}`)
})

test('GET attachment malformed id keeps constant control', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'olx-att2-'))
  const { child, port } = startEngine({ LEXVAULT_DATA_DIR: dataDir })
  t.after(() => { try { child.kill() } catch {} fs.rmSync(dataDir, { recursive: true, force: true }) })
  await waitUp(port, child)
  const r = await call(port, 'GET', '/api/document/attachment?id=bad')
  assert.strictEqual(r.status, 404)
  assert.strictEqual(r.body.error, 'unknown attachment')
})
