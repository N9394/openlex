const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')

function startServer(env) {
  const port = 24000 + Math.floor(Math.random() * 1000)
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

test('config token + policy endpoints require hub token or pane (no unauth token replace / policy mutate)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-cfgpol-auth-'))
  const eng = startServer({ LEXVAULT_DATA_DIR: dataDir })
  try {
    await waitFor(eng.port)
    const token = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
    const auth = { Authorization: 'Bearer ' + token }
    const pane = { 'Sec-Fetch-Site': 'same-origin', Origin: 'http://127.0.0.1:' + eng.port, Host: '127.0.0.1:' + eng.port }

    const cases = [
      ['GET', '/api/policy'],
      ['POST', '/api/policy', { rule: { mode: 'local-only' } }],
      ['POST', '/api/config/token', { token: 'evil-replacement' }],
    ]
    for (const [method, url, body] of cases) {
      const r = await call(eng.port, method, url, body || null)
      assert.equal(r.status, 401, `${method} ${url} should be 401 without auth`)
      assert.equal(r.json?.error, 'hub token required')
    }

    const pol = await call(eng.port, 'GET', '/api/policy', null, auth)
    assert.equal(pol.status, 200)
    assert.ok(pol.json?.modes)

    const setPol = await call(eng.port, 'POST', '/api/policy', { rule: { mode: 'local-only' } }, auth)
    assert.equal(setPol.status, 200)
    assert.equal(setPol.json?.ok, true)

    const setTok = await call(eng.port, 'POST', '/api/config/token', { token: 'test-token' }, pane)
    assert.equal(setTok.status, 200)
    assert.equal(setTok.json?.ok, true)
  } finally {
    eng.child.kill('SIGKILL')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
