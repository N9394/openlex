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

test('config judge endpoint requires hub token or pane (no unauth read/mutate)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-judge-auth-'))
  const eng = startServer({ LEXVAULT_DATA_DIR: dataDir })
  try {
    await waitFor(eng.port)
    const token = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
    const auth = { Authorization: 'Bearer ' + token }
    const pane = { 'Sec-Fetch-Site': 'same-origin', Origin: 'http://127.0.0.1:' + eng.port, Host: '127.0.0.1:' + eng.port }

    // Reads stay open to local programs (the contract local_api_auth pins);
    // writes need the token or a pane.
    const read = await call(eng.port, 'GET', '/api/config/judge')
    assert.equal(read.status, 200, 'GET is a pure read and stays open')
    assert.equal(typeof read.json?.enabled, 'boolean')
    for (const headers of [null, { Authorization: 'Bearer ' + '0'.repeat(64) }]) {
      const refused = await call(eng.port, 'POST', '/api/config/judge', { enabled: false }, headers)
      assert.equal(refused.status, 401, 'POST without the token is refused')
      assert.equal(refused.json?.error, 'hub token required')
    }

    const got = await call(eng.port, 'GET', '/api/config/judge', null, auth)
    assert.equal(got.status, 200)
    assert.equal(typeof got.json?.enabled, 'boolean')

    const set = await call(eng.port, 'POST', '/api/config/judge', { enabled: true }, pane)
    assert.equal(set.status, 200)
    assert.equal(set.json?.enabled, true)
  } finally {
    eng.child.kill('SIGKILL')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
