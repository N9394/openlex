const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')

function startServer(env) {
  const port = 20000 + Math.floor(Math.random() * 1000)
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

function call(port, method, p, body, headers, { resolveOnHeaders = false } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
    }, (res) => {
      if (resolveOnHeaders) {
        res.resume()
        resolve({ status: res.statusCode, json: null, raw: '' })
        return
      }
      let raw = ''
      res.on('data', (c) => { raw += c; if (raw.length > 2000) req.destroy(); })
      res.on('end', () => {
        let json = null; try { json = JSON.parse(raw) } catch {}
        resolve({ status: res.statusCode, json, raw })
      })
    })
    req.on('error', (e) => {
      if (e.code === 'ECONNRESET') { resolve({ status: 0, json: null, raw: '' }); return; }
      reject(e)
    })
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function waitFor(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await call(port, 'GET', '/health'); if (r.status === 200) return } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('server did not start')
}

test('POST /api/chat requires hub token or pane (no unauthenticated agent execution)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-chat-auth-'))
  const eng = startServer({ LEXVAULT_DATA_DIR: dataDir })
  try {
    await waitFor(eng.port)
    const token = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
    const auth = { Authorization: 'Bearer ' + token }
    const pane = { 'Sec-Fetch-Site': 'same-origin' }

    const noAuth = await call(eng.port, 'POST', '/api/chat', { text: 'hello' })
    assert.equal(noAuth.status, 401)
    assert.equal(noAuth.json?.error, 'hub token required')

    // With token the request passes auth gate (gets past 401 into SSE handler).
    const withAuth = await call(eng.port, 'POST', '/api/chat', { text: 'hello', docId: 't1' }, auth, { resolveOnHeaders: true })
    assert.notEqual(withAuth.status, 401)

    // Pane (same-origin) passes auth gate.
    const withPane = await call(eng.port, 'POST', '/api/chat', { text: 'hello', docId: 't2' }, pane, { resolveOnHeaders: true })
    assert.notEqual(withPane.status, 401)
  } finally {
    eng.child.kill('SIGKILL')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
