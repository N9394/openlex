const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')

function startServer(env) {
  const port = 34000 + Math.floor(Math.random() * 1000)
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

async function waitFor(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try { const r = await call(port, 'GET', '/health'); if (r.status === 200) return } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('server did not start')
}

test('download action endpoints require hub token or pane (no unauth downloads)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-dl-auth-'))
  const eng = startServer({ LEXVAULT_DATA_DIR: dataDir })
  try {
    await waitFor(eng.port)
    const token = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
    const auth = { Authorization: 'Bearer ' + token }

    for (const url of ['/api/download/model', '/api/download/pack']) {
      const r = await call(eng.port, 'POST', url, {})
      assert.equal(r.status, 401, `POST ${url} should be 401 without auth`)
      assert.equal(r.json?.error, 'hub token required')
    }

    // Authorised request passes auth gate and reaches handler.
    // /api/download/pack with no jurisdiction returns the handler's 400 (not 401),
    // proving auth passed and normal validation ran.
    const authedPack = await call(eng.port, 'POST', '/api/download/pack', {}, auth)
    assert.equal(authedPack.status, 400)
    assert.equal(authedPack.json?.error, 'missing jurisdiction')

    // Pane (same-origin) also passes the gate.
    const panePack = await call(eng.port, 'POST', '/api/download/pack', {}, { 'Sec-Fetch-Site': 'same-origin' })
    assert.equal(panePack.status, 400)
    assert.equal(panePack.json?.error, 'missing jurisdiction')
  } finally {
    eng.child.kill('SIGKILL')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
