"use strict"
/**
 * POST auth class invariant, not one route at a time.
 *
 * Every POST dispatch path in server.js must be under /api/, because the
 * global token gate only covers that prefix; the gate must run before the
 * first route; and a no-token POST is refused on one route per dispatch
 * shape. Per-route token tests live in local_api_auth.test.js and
 * api_authz*.test.js - this file fails if a future route escapes the prefix
 * or the gate moves behind routing.
 *
 * The class was measured end to end (41 guards / 42 paths / 53 POST entry
 * points) by the pod's scripts/audit_openlex_post_auth_matrix.cjs; this test
 * is the durable half.
 *
 *   node --test test/post_auth_class.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const GLOBAL_GATE = /if \(req\.method === 'POST' && p\.startsWith\('\/api\/'\) && !isPaneRequest\(req\) && !hub\.tokenOk\(req\)\)/
const PATH_TEST = /\bp\.?\s*(===|startsWith)\s*\(?\s*'([^']+)'/g

const codeOnly = (line) => line
  .replace(/\/\/.*$/, "")
  .replace(/'(?:[^'\\]|\\.)*'/g, "''")
  .replace(/"(?:[^"\\]|\\.)*"/g, '""')
  .replace(/`(?:[^`\\]|\\.)*`/g, "``")

const pathTests = (text) => {
  const out = []
  let m
  PATH_TEST.lastIndex = 0
  while ((m = PATH_TEST.exec(text))) out.push(m[2])
  return out
}

test('class: every POST dispatch path is under /api/ and the token gate precedes routing', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8')
  // CRLF checkouts (Windows CI) must not change the scan: split on any EOL.
  const lines = src.split(/\r?\n/)
  const depths = []
  let depth = 0
  for (const line of lines) {
    depths.push(depth)
    for (const ch of codeOnly(line)) { if (ch === '{') depth++; else if (ch === '}') depth-- }
  }
  const gate = lines.findIndex((l) => GLOBAL_GATE.test(l))
  assert.ok(gate >= 0, 'the global POST token gate is present in server.js')
  const guards = []
  for (let i = 0; i < lines.length; i++) {
    if (GLOBAL_GATE.test(lines[i])) continue
    const m = lines[i].match(/if \(req\.method === 'POST' && (.+)$/)
    if (!m) continue
    const paths = pathTests(m[1])
    if (paths.length) guards.push({ line: i + 1, depth: depths[i], paths })
  }
  // A style rewrite that hides routes from this scan must fail loudly, not
  // silently shrink the checked set (the measured pin had 41 guards).
  assert.ok(guards.length >= 40, `the POST dispatch scan still finds the chain (found ${guards.length}); update the scan if server.js changed style`)
  for (const g of guards) {
    for (const p of g.paths) assert.ok(p.startsWith('/api/'), `POST route outside /api/ at server.js:${g.line}: ${p} (the token gate only covers /api/)`)
  }
  const firstRoute = Math.min(...guards.map((g) => g.line))
  assert.ok(gate + 1 < firstRoute, `the token gate (line ${gate + 1}) must run before the first POST route (line ${firstRoute})`)
  for (const shape of ['/api/chat', '/api/mcp', '/api/matters', '/api/hub/ack', '/api/panel/run', '/api/harness/section', '/api/local/use']) {
    assert.ok(guards.some((g) => g.paths.includes(shape)), `the scan still sees the ${shape} shape`)
  }
})

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-postauth-'))
let child = null
let base = ''
let token = ''

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

async function post(p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => null) }
}

test.before(async () => {
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_DATA_DIR: DATA, LEXVAULT_SIDECAR_PORT: String(port), OPENLEX_MONITORS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
  token = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
})

test.after(() => {
  if (child) child.kill('SIGTERM')
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('runtime: a no-token POST is refused on one route per dispatch shape', async () => {
  // exact, prefix, nested-in-prefix (hub, panel, harness) and one guard
  // covering two paths - the shapes the dispatch chain uses.
  for (const p of ['/api/chat', '/api/mcp', '/api/matters', '/api/hub/ack', '/api/panel/run', '/api/harness/section', '/api/local/use']) {
    const r = await post(p, {})
    assert.strictEqual(r.status, 401, `${p}: ${JSON.stringify(r.json)}`)
    assert.deepStrictEqual(r.json, { error: 'hub token required' }, p)
  }
  const withToken = await post('/api/spend/cap', {}, { Authorization: `Bearer ${token}` })
  assert.notStrictEqual(withToken.status, 401, `the hub token is the other way in: ${JSON.stringify(withToken.json)}`)
})
