"use strict"
/**
 * Phase 5 web access: guard (public hosts only), data-policy gate, RIS
 * adapter, browser read + save with provenance.
 *
 *   node --test test/web.test.js
 *   OPENLEX_TEST_NETWORK=1 node --test test/web.test.js   # + live RIS and browser
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-web-'))
process.env.LEXVAULT_DATA_DIR = DATA
const NET = process.env.OPENLEX_TEST_NETWORK === '1'

const guard = require('../src/web/guard')
const policy = require('../src/policy')
test.after(async () => { await require('../src/web/browser').close(); fs.rmSync(DATA, { recursive: true, force: true }) })

test('private and loopback addresses are recognised', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.10', '169.254.1.1', '100.100.100.100', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.ok(guard.privateIp(ip), ip)
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111']) assert.ok(!guard.privateIp(ip), ip)
})

test('only public http(s) URLs pass', async () => {
  for (const bad of ['file:///etc/passwd', 'http://localhost:18001/api/policy', 'http://127.0.0.1:6333', 'http://[::1]/', 'http://10.0.0.5/', 'http://sidecar.local/', 'javascript:alert(1)', 'not a url']) {
    await assert.rejects(guard.assertPublicUrl(bad), undefined, bad)
  }
  const u = await guard.assertPublicUrl('https://93.184.216.34/x')
  assert.strictEqual(u.hostname, '93.184.216.34')
})

test('web access follows the data policy and is audited by host only', () => {
  assert.match(guard.checkWeb('www.ris.bka.gv.at', 'web_fetch'), /BLOCKED by data policy/)
  policy.setRule(null, { mode: 'allow-list', providers: ['web'] })
  assert.strictEqual(guard.checkWeb('www.ris.bka.gv.at', 'web_fetch'), null)
  policy.setRule('m_priv', { mode: 'local-only' })
  assert.match(policy.withMatter('m_priv', () => guard.checkWeb('example.com', 'web_fetch')), /BLOCKED/)
  const lines = fs.readFileSync(policy.AUDIT_PATH, 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepStrictEqual(lines.map((l) => [l.provider, l.model, l.decision]), [
    ['web', 'www.ris.bka.gv.at', 'blocked'], ['web', 'www.ris.bka.gv.at', 'allowed'], ['web', 'example.com', 'blocked'],
  ])
})

test('agent tools refuse local URLs before any policy or network step', async () => {
  const { dispatch } = require('../src/tools')
  const r = await dispatch({}, 'web_fetch', { url: 'http://127.0.0.1:18001/api/workspace' })
  assert.match(r.output, /ERROR: refusing private network address/)
})

test('RIS live search returns in-force metadata', { skip: !NET || !require('../src/web/ris').liveAllowed() }, async () => { // RIS terms: only 20:00–05:00 Vienna time, weekends, holidays
  const r = await require('../src/web/ris').searchBundesrecht('Verjährung Schadenersatz', { limit: 5 })
  assert.ok(r.total > 0)
  const x = r.results[0]
  assert.ok(x.title && x.url && /ris\.bka\.gv\.at/.test(x.url))
  assert.strictEqual(typeof x.inForce, 'boolean')
})

test('browser reads a page and saves it with provenance', { skip: !NET }, async () => {
  const ws = require('../src/workspace')
  ws.setBase(path.join(DATA, 'ws'))
  const browser = require('../src/web/browser')
  const page = await browser.fetchPage('https://example.com/')
  assert.match(page.title, /Example Domain/)
  assert.match(page.text, /documentation examples/i)
  const saved = await browser.saveToMatter('https://example.com/', 'Acme')
  assert.strictEqual(saved.files.length, 3)
  const prov = JSON.parse(fs.readFileSync(saved.files[2], 'utf8'))
  assert.match(prov.sha256.text, /^[a-f0-9]{64}$/)
  const crypto = require('crypto')
  assert.strictEqual(crypto.createHash('sha256').update(fs.readFileSync(saved.files[1])).digest('hex'), prov.sha256.screenshot)
})

// --- R1-R3: safeFetch redirect/SSRF regression (offline, fail-closed) ---
//
// safeFetch pins each hop to a validated address and dials it through its
// own transport, so stubbing global fetch/DNS no longer reaches it: a stubbed
// DNS answer sent the pinned connect to 93.184.216.34 for real (135 s TCP
// timeout in CI). The harness below uses public IP literals (no DNS at all),
// real local HTTP servers for every hop, and the guard's documented
// _setTransportForTest seam to route the dial to the local server.

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}
function close(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

const PUBLIC_A = '93.184.216.34' // example.com; never contacted, the transport routes to localhost
const PUBLIC_B = '8.8.8.8' // ditto

// routes: "<public host>:<public port>" -> local port. An unknown route
// throws, so a test can never fall through to the real network.
function routeTo(routes) {
  guard._setTransportForTest(async (u, init) => {
    const key = `${u.hostname}:${u.port}`
    const local = routes[key]
    if (!local) throw new Error(`offline harness: no local route for ${key}`)
    // The real pinned transport never follows redirects; keep that shape.
    return fetch(`http://127.0.0.1:${local}${u.pathname}${u.search}`, { ...init, redirect: 'manual' })
  })
}

test('R1: safeFetch blocks redirect to loopback/private target (fail-closed)', { timeout: 10000 }, async () => {
  const http = require('http')
  let hitsB = 0
  const serverB = http.createServer((req, res) => { hitsB++; res.writeHead(200); res.end('SECRET') })
  const portB = await listen(serverB)
  const serverA = http.createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${portB}/leak` })
    res.end()
  })
  const portA = await listen(serverA)
  routeTo({ [`${PUBLIC_A}:${portA}`]: portA })
  try {
    await assert.rejects(
      () => guard.safeFetch(`http://${PUBLIC_A}:${portA}/start`, {}, { check: true, maxRedirects: 3 }),
      /refusing private network address for 127\.0\.0\.1/
    )
    assert.strictEqual(hitsB, 0, 'private redirect target must not be contacted')
  } finally {
    guard._setTransportForTest(null)
    await close(serverA)
    await close(serverB)
  }
})

test('R2: safeFetch blocks redirect to IPv6-mapped/metadata private targets (fail-closed)', { timeout: 10000 }, async () => {
  const http = require('http')
  const targets = [
    ['http://[::ffff:127.0.0.1]/leak', /refusing private network address for ::ffff:7f00:1/], // URL parser canonicalises the literal
    ['http://169.254.169.254/latest/meta-data/', /refusing private network address for 169\.254\.169\.254/],
    ['http://10.0.0.1/internal', /refusing private network address for 10\.0\.0\.1/],
  ]
  let current = targets[0][0]
  const serverA = http.createServer((req, res) => { res.writeHead(302, { location: current }); res.end() })
  const portA = await listen(serverA)
  routeTo({ [`${PUBLIC_A}:${portA}`]: portA })
  try {
    for (const [target, expected] of targets) {
      current = target
      await assert.rejects(
        () => guard.safeFetch(`http://${PUBLIC_A}:${portA}/start`, {}, { check: true, maxRedirects: 3 }),
        expected,
        `expected redirect to ${target} to be blocked`
      )
    }
  } finally {
    guard._setTransportForTest(null)
    await close(serverA)
  }
})

test('R3: safeFetch strips sensitive headers on cross-origin redirect', { timeout: 10000 }, async () => {
  const http = require('http')
  const seen = { a: null, b: null }
  const serverB = http.createServer((req, res) => {
    seen.b = { authorization: req.headers.authorization, cookie: req.headers.cookie, 'x-api-key': req.headers['x-api-key'] }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  const portB = await listen(serverB)
  const serverA = http.createServer((req, res) => {
    seen.a = { authorization: req.headers.authorization, cookie: req.headers.cookie, 'x-api-key': req.headers['x-api-key'] }
    res.writeHead(302, { location: `http://${PUBLIC_B}:${portB}/next` })
    res.end()
  })
  const portA = await listen(serverA)
  routeTo({ [`${PUBLIC_A}:${portA}`]: portA, [`${PUBLIC_B}:${portB}`]: portB })
  try {
    const res = await guard.safeFetch(`http://${PUBLIC_A}:${portA}/start`, {
      headers: { Authorization: 'Bearer secret', Cookie: 'session=abc', 'X-Api-Key': 'key123', Accept: 'text/plain' }
    }, { check: true, maxRedirects: 3 })
    assert.strictEqual(res.status, 200)
    assert.strictEqual(seen.a.authorization, 'Bearer secret', 'first hop must receive the caller headers')
    assert.strictEqual(seen.b.authorization, undefined, 'Authorization must be stripped on cross-origin redirect')
    assert.strictEqual(seen.b.cookie, undefined, 'Cookie must be stripped on cross-origin redirect')
    assert.strictEqual(seen.b['x-api-key'], undefined, 'X-Api-Key must be stripped on cross-origin redirect')
  } finally {
    guard._setTransportForTest(null)
    await close(serverA)
    await close(serverB)
  }
})
