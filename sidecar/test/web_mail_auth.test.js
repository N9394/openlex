const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { spawn } = require('node:child_process')

function startServer(env) {
  const port = 25000 + Math.floor(Math.random() * 1000)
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

test('web login + mail file require hub token or pane (no unauth local actions)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-webmail-auth-'))
  const eng = startServer({ LEXVAULT_DATA_DIR: dataDir })
  try {
    await waitFor(eng.port)
    const token = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
    const auth = { Authorization: 'Bearer ' + token }
    const pane = { 'Sec-Fetch-Site': 'same-origin', Origin: 'http://127.0.0.1:' + eng.port, Host: '127.0.0.1:' + eng.port }

    // Unauthenticated: must be blocked before any action.
    const noLogin = await call(eng.port, 'POST', '/api/web/login', { url: 'https://example.com' })
    assert.equal(noLogin.status, 401, 'POST /api/web/login should be 401 without auth')
    assert.equal(noLogin.json?.error, 'hub token required')

    const noMail = await call(eng.port, 'POST', '/api/mail/file', { matterId: 'x', subject: 's', body: 'b' })
    assert.equal(noMail.status, 401, 'POST /api/mail/file should be 401 without auth')
    assert.equal(noMail.json?.error, 'hub token required')

    // Authorised (token): passes auth gate and reaches handler (handler validates input).
    const mailAuthed = await call(eng.port, 'POST', '/api/mail/file', { matterId: 'no-such-matter', subject: 's', body: 'b' }, auth)
    assert.notEqual(mailAuthed.status, 401, 'authed mail/file must pass auth gate')
    assert.equal(mailAuthed.status, 400)
    assert.equal(mailAuthed.json?.error, 'pick a matter first')

    // Authorised (pane): passes auth gate; localhost URL is rejected by handler's SSRF guard, not by auth.
    const loginPane = await call(eng.port, 'POST', '/api/web/login', { url: 'http://127.0.0.1/' }, pane)
    assert.notEqual(loginPane.status, 401, 'pane web/login must pass auth gate')
    assert.equal(loginPane.status, 400)
  } finally {
    eng.child.kill('SIGKILL')
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
