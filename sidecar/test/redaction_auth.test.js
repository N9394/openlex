const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')

function startServer(env) {
  const port = 33000 + Math.floor(Math.random() * 1000)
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
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (c) => { stderr += c })
  return { child, port, dataDir: env.LEXVAULT_DATA_DIR, getStderr: () => stderr }
}

function call(port, method, p, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
    }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => { let json = null; try { json = JSON.parse(raw) } catch {} resolve({ status: res.statusCode, json, raw }) })
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function waitFor(port, tries = 150, stderrFn) {
  for (let i = 0; i < tries; i++) {
    try { const r = await call(port, 'GET', '/health'); if (r.status === 200) return } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('server did not start' + (stderrFn ? '\n' + stderrFn() : ''))
}

test('POST /api/redaction/* requires hub token or same-origin pane', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-redaction-auth-'))
  const eng = startServer({ LEXVAULT_DATA_DIR: dataDir })
  try {
    await waitFor(eng.port, 150, eng.getStderr)
    const token = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
    const auth = { Authorization: 'Bearer ' + token }

    const endpoints = [
      ['/api/redaction/check', {}],
      ['/api/redaction/confirm', { id: 'nope' }],
      ['/api/redaction/cancel', { id: 'nope' }],
      ['/api/redaction/settings', { check: true }],
      ['/api/redaction/model', { action: 'status' }],
    ]

    for (const [url, body] of endpoints) {
      const r = await call(eng.port, 'POST', url, body)
      assert.equal(r.status, 401, `POST ${url} should be 401 without auth`)
      assert.equal(r.json?.error, 'hub token required')
    }

    // Authed requests pass the auth gate and reach handlers (not 401).
    // Use safe bodies that do not trigger model download or external calls.
    const settings = await call(eng.port, 'POST', '/api/redaction/settings', { check: true }, auth)
    assert.notEqual(settings.status, 401, 'authed settings should pass auth gate')
    assert.equal(settings.status, 200)

    // model action=status may return 200 (runtime available) or 409 (ONNX not bundled
    // in this env) — both mean the handler ran past the auth gate.
    const model = await call(eng.port, 'POST', '/api/redaction/model', { action: 'status' }, auth)
    assert.notEqual(model.status, 401, 'authed model status should pass auth gate')
    assert.ok(model.status === 200 || model.status === 409, `expected handler response, got ${model.status}`)

    // Read policy: GET /api/redaction stays open (status/settings view) even though
    // mutating POST actions are gated.
    const read = await call(eng.port, 'GET', '/api/redaction')
    assert.equal(read.status, 200, 'GET /api/redaction should remain open (read-only)')
    assert.ok(read.json && typeof read.json === 'object')
    for (const k of ['settings', 'needed', 'model', 'detection', 'patterns']) {
      assert.ok(k in read.json, `GET /api/redaction missing key ${k}`)
    }
  } finally {
    eng.child.kill('SIGKILL')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
