const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')

function startServer(env) {
  const port = 19000 + Math.floor(Math.random() * 1000)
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
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(raw) } catch {}
        resolve({ status: res.statusCode, json, raw })
      })
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function waitFor(port, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await call(port, 'GET', '/health')
      if (r.status === 200) return
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('server did not start')
}

test('matters endpoints require hub token or pane (no unauthenticated local access)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-matters-auth-'))
  const eng = startServer({ LEXVAULT_DATA_DIR: dataDir })
  try {
    await waitFor(eng.port)
    const token = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
    const auth = { Authorization: 'Bearer ' + token }
    const pane = { 'Sec-Fetch-Site': 'same-origin' }

    // Unauthenticated reads/mutations are denied.
    const noAuthCases = [
      ['GET', '/api/matters'],
      ['GET', '/api/matters?all=1'],
      ['GET', '/api/matters/overview?id=m1'],
      ['GET', '/api/matters/recall?id=m1&q=test'],
      ['POST', '/api/matters', { title: 'X' }],
      ['POST', '/api/matters/update', { id: 'm1', patch: { title: 'Y' } }],
      ['POST', '/api/matters/bind', { id: 'm1', docId: 'd1', title: 't' }],
      ['POST', '/api/matters/policy', { id: 'm1', rule: { mode: 'local-only' } }],
    ]
    for (const [method, url, body] of noAuthCases) {
      const r = await call(eng.port, method, url, body || null)
      assert.equal(r.status, 401, `${method} ${url} should be 401 without auth`)
      assert.equal(r.json?.error, 'hub token required')
    }

    // Hub token works for read + create.
    const listed = await call(eng.port, 'GET', '/api/matters', null, auth)
    assert.equal(listed.status, 200)
    assert.ok(Array.isArray(listed.json?.matters))

    const created = await call(eng.port, 'POST', '/api/matters', { title: 'Acme', client: 'Acme Corp' }, auth)
    assert.equal(created.status, 200)
    assert.equal(created.json?.ok, true)
    assert.equal(created.json?.matter?.title, 'Acme')

    // Pane (same-origin) works.
    const paneListed = await call(eng.port, 'GET', '/api/matters', null, pane)
    assert.equal(paneListed.status, 200)
    assert.ok(Array.isArray(paneListed.json?.matters))
  } finally {
    eng.child.kill('SIGKILL')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
