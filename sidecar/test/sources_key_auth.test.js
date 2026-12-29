const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')

function startServer(env) {
  const port = 31000 + Math.floor(Math.random() * 1000)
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

test('sources key endpoints require hub token or pane (no unauth secret write/delete)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-src-key-auth-'))
  const eng = startServer({ LEXVAULT_DATA_DIR: dataDir })
  try {
    await waitFor(eng.port)
    const token = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
    const auth = { Authorization: 'Bearer ' + token }
    const pane = { 'Sec-Fetch-Site': 'same-origin', Origin: 'http://127.0.0.1:' + eng.port, Host: '127.0.0.1:' + eng.port }

    // Unauthenticated: must be blocked before any secret write/delete (generic + law key paths).
    const cases = [
      ['POST', '/api/sources/key', { name: 'mydb', key: 'evil-secret' }],
      ['POST', '/api/sources/key', { name: 'mydb', key: null }],
      ['POST', '/api/sources/key', { name: 'eurlex', key: 'evil-secret' }],
    ]
    for (const [method, url, body] of cases) {
      const r = await call(eng.port, method, url, body)
      assert.equal(r.status, 401, `${method} ${url} (${body.name}/${body.key === null ? 'delete' : 'set'}) should be 401 without auth`)
      assert.equal(r.json?.error, 'hub token required')
    }

    // Authorised (token/pane): passes auth gate and reaches handler.
    // Handler outcome depends on host secret backend (secret-tool may be unavailable);
    // the security property is: not 401 (gate passed).
    const setKey = await call(eng.port, 'POST', '/api/sources/key', { name: 'mydb', key: 'test-secret' }, auth)
    assert.notEqual(setKey.status, 401, 'authed key set must pass auth gate')

    const delKey = await call(eng.port, 'POST', '/api/sources/key', { name: 'mydb', key: null }, auth)
    assert.notEqual(delKey.status, 401, 'authed key delete must pass auth gate')
  } finally {
    eng.child.kill('SIGKILL')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
