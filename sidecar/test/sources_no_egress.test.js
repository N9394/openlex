"use strict"
/**
 * Egress pin: GET /api/sources (and /api/sources/law) must not emit outbound
 * HTTP under the default policy, even though legalize.statusNote() calls
 * freshen() in the background. A capture server stands in for the GitHub API
 * (OPENLEX_LEGALIZE_GITHUB); a positive control then allows web in the policy
 * and shows the same capture DOES receive the request, so the pin can fail.
 *
 *   node --test test/sources_no_egress.test.js
 *
 * No real network: every outbound target is 127.0.0.1.
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-sources-egress-'))
const hits = []
const capture = http.createServer((req, res) => {
  hits.push(req.url)
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end('[]')
})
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

async function call(method, p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test.before(async () => {
  await new Promise((r) => capture.listen(0, '127.0.0.1', r))
  const captureUrl = `http://127.0.0.1:${capture.address().port}`
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      OPENLEX_MONITORS: '0',
      OPENLEX_PACE_SCALE: '0',
      OPENLEX_LEGALIZE_GITHUB: captureUrl,
      // A present key makes Legalize "ready", so statusNote() (and its freshen()) really runs.
      // The connector's key id is "source-legalize" (connectors/index.js keyName()).
      OPENLEX_KEY_SOURCE_LEGALIZE: 'leg_000000000000',
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  })
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await sleep(200)
  }
  token = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
})

test.after(async () => {
  if (child && !child.killed) {
    child.kill('SIGTERM')
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)])
  }
  await new Promise((r) => capture.close(r))
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

test('GET /api/sources makes no outbound request under the default policy', async () => {
  hits.length = 0
  const sources = await call('GET', '/api/sources')
  assert.strictEqual(sources.status, 200, JSON.stringify(sources.json))
  const law = await call('GET', '/api/sources/law')
  assert.strictEqual(law.status, 200, JSON.stringify(law.json))
  // freshen() is fire-and-forget; give an unguarded request time to arrive.
  await sleep(1000)
  assert.deepStrictEqual(hits, [], `GET /api/sources went online: ${hits.join(', ')}`)

  // Positive control: the same capture receives the request once web is allowed,
  // so the pin above is not vacuous.
  const allowed = await call('POST', '/api/policy', { rule: { mode: 'allow-list', providers: ['web'] } }, { Authorization: `Bearer ${token}` })
  assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.json))
  const again = await call('GET', '/api/sources')
  assert.strictEqual(again.status, 200)
  const deadline = Date.now() + 5000
  while (!hits.length && Date.now() < deadline) await sleep(100)
  assert.ok(hits.length > 0, 'the capture never saw the legalize request even with web allowed')
  assert.ok(hits.every((u) => u.startsWith('/orgs/legalize-dev/repos')), hits.join(', '))
})
