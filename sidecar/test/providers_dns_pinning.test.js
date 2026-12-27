"use strict"
/**
 * Provider connect-time DNS pinning (item 235, census G1):
 *
 * PR #290 blocks literal private/link-local/metadata baseUrls at
 * settings-save time, but a public hostname that resolves to a private
 * address at connect time still reached the provider API key (P3 probe).
 *
 *   node --test test/providers_dns_pinning.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-prov-dns-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-fake-SECRET-235'

let hits = 0
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    hits++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'm1' }] }))
  })
})

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  // 'custom' allows a non-declared hostname (settings endpoint allowlist permits
  // custom firm-named servers); the DNS override below simulates that hostname
  // resolving to a private address at connect time (the item 235 rebind case).
  settings.update({ provider: 'custom', overrides: { baseUrl: 'http://rebind.attacker.test:1234/v1', model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'custom' })
})
test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

const pg = require('../src/providers/guard')
const settings = require('../src/providers/settings')
const openai = require('../src/providers/openai')

test('fail-before baseline: a rebind hostname resolving to loopback is refused before the stub is touched', async () => {
  pg._setResolveOverride(() => ['127.0.0.1'])
  const p = settings.resolve('custom')
  const key = 'sk-fake-SECRET-235'
  const before = hits
  await assert.rejects(openai.test(p, key), (e) => /private network address|refusing local address/i.test(e.message))
  assert.strictEqual(hits, before, 'no request reached the stub')
  pg._setResolveOverride(null)
})

test('legitimate local-server (declared local) still works with the seam', async () => {
  pg._setAllowPrivateForTest(true)
  pg._setResolveOverride(() => ['127.0.0.1'])
  const p = { id: 'local', kind: 'openai', label: 'local', baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-x', nativeTools: false }
  const r = await openai.test(p, 'sk-x')
  assert.ok(r.ok)
  pg._setAllowPrivateForTest(false)
  pg._setResolveOverride(null)
})

test('a genuinely public resolution (non-private) is allowed to connect', async () => {
  pg._setResolveOverride(() => ['93.184.216.34'])
  const p = settings.resolve('custom')
  const key = 'sk-fake-SECRET-235'
  let err = null
  try { await openai.test(p, key) } catch (e) { err = e }
  assert.ok(err, 'connection to the public IP fails (no listener)')
  assert.ok(!/private network address|refusing local address/i.test(err.message), `guard must not block: ${err.message}`)
  pg._setResolveOverride(null)
})