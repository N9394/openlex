"use strict"
/**
 * Regression pin: GET /api/sources must not emit outbound HTTP when web
 * policy disallows (default policy). legalize.statusNote() triggers freshen()
 * which is policy-gated; this test fails if freshen makes an unguarded request.
 *
 *   node --test test/legalize_egress_pin.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const ENG_TOKENS = new Map()

function startEngine(env) {
  const port = 25000 + Math.floor(Math.random() * 800)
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
  if (env.LEXVAULT_DATA_DIR) ENG_TOKENS.set(port, path.join(env.LEXVAULT_DATA_DIR, 'run', 'hub.token'))
  return { child, port }
}

function call(port, method, p, body) {
  const headers = body ? { 'Content-Type': 'application/json' } : {}
  const tp = ENG_TOKENS.get(port)
  if (tp) { try { headers.Authorization = `Bearer ${fs.readFileSync(tp, 'utf8').trim()}` } catch { /* engine not up yet */ } }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, ...JSON.parse(raw) }) } catch { resolve({ status: res.statusCode, raw }) }
      })
    })
    req.on('error', reject)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

async function waitUp(port) {
  for (let i = 0; i < 100; i++) {
    try { const r = await call(port, 'GET', '/health'); if (r.status === 200) return } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('engine did not start')
}

test('GET /api/sources emits no outbound HTTP when web policy disallows (default policy)', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-egress-pin-'))
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })

  // Fake a local legalize copy so connector state is "ready" (offlineOnly) and
  // status() calls statusNote() -> freshen(). This is the configuration where an
  // unguarded freshen() would egress.
  const copyDir = path.join(dataDir, 'law-data', 'legalize', 'at')
  fs.mkdirSync(copyDir, { recursive: true })
  fs.writeFileSync(path.join(copyDir, 'meta.json'), JSON.stringify({ indexed: true, updated: '2026-10-01' }))

  let hits = 0
  const capture = http.createServer((req, res) => {
    hits++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify([{ name: 'legalize-at', pushed_at: '2026-10-29T17:01:45Z', size: 1 }]))
  })
  await new Promise((r) => capture.listen(0, '127.0.0.1', r))
  t.after(() => capture.close())

  const eng = startEngine({
    LEXVAULT_DATA_DIR: dataDir,
    OPENLEX_LEGALIZE_GITHUB: `http://127.0.0.1:${capture.address().port}`,
    OPENLEX_PACE_SCALE: '0',
    // Default policy is local-only (no web). Fresh data dir => no cached freshness,
    // so legalize.statusNote() will attempt freshen() unless policy-gated.
  })
  t.after(() => eng.child.kill())
  await waitUp(eng.port)

  hits = 0
  const r = await call(eng.port, 'GET', '/api/sources')
  assert.strictEqual(r.status, 200, `GET /api/sources should return 200, got ${r.status}: ${r.raw || ''}`)

  // Give any accidental background freshen() a moment to fire.
  await new Promise((r) => setTimeout(r, 500))

  assert.strictEqual(hits, 0, 'GET /api/sources must not emit outbound HTTP when web policy disallows (default policy)')
})
