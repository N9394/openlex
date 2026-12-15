"use strict"
/**
 * DNS-pinning (rebinding) tests for web/guard.js safeFetch.
 *
 * The guard must resolve a host ONCE, validate that the answer is public,
 * and connect to that validated address (Host/SNI preserved) — never let
 * the HTTP stack re-resolve the name, where a second answer could point
 * at loopback/private addresses (DNS rebinding TOCTOU).
 *
 *   node --test test/dns_pinning.test.js
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const dns = require('dns')
const guard = require('../src/web/guard')

const PUBLIC = '203.0.113.7' // TEST-NET-3 documentation range; not private per guard policy

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', r))
}

test('pinned lookup answers with the validated addresses, ignoring any later resolution', async () => {
  assert.equal(typeof guard._pinnedLookup, 'function', 'guard must expose the pinned lookup used for connecting')
  const addrs = [{ address: PUBLIC, family: 4 }, { address: '2001:db8::7', family: 6 }]
  const lookup = guard._pinnedLookup(addrs)
  const all = await new Promise((res, rej) => lookup('rebind.test', { all: true }, (e, a) => (e ? rej(e) : res(a))))
  assert.deepEqual(all, addrs)
  const one = await new Promise((res, rej) => lookup('anything.test', {}, (e, address, family) => (e ? rej(e) : res([address, family]))))
  assert.deepEqual(one, [PUBLIC, 4])
})

test('validated resolution is single-shot and refuses a public->private flip', async () => {
  assert.equal(typeof guard._resolveValidated, 'function')
  const realPromises = dns.promises.lookup
  let calls = 0
  dns.promises.lookup = async () => {
    calls++
    return calls === 1 ? [{ address: PUBLIC, family: 4 }] : [{ address: '127.0.0.1', family: 4 }]
  }
  try {
    const addrs = await guard._resolveValidated('flip.test')
    assert.deepEqual(addrs, [{ address: PUBLIC, family: 4 }])
    // The second (flipped) answer must never be what a connect would use:
    // _resolveValidated is called once per hop and the connect path pins it.
    assert.equal(calls, 1)
    await assert.rejects(() => guard._resolveValidated('flip2.test'), /private network/)
  } finally { dns.promises.lookup = realPromises }
})

test('safeFetch never connects to loopback when a rebind flips the second resolution', async (t) => {
  let hits = 0
  const server = http.createServer((req, res) => { hits++; res.end('loopback-hit') })
  await listen(server)
  t.after(() => server.close())
  const port = server.address().port

  const realPromises = dns.promises.lookup
  const realLookup = dns.lookup
  dns.promises.lookup = async () => [{ address: PUBLIC, family: 4 }]
  // The callback resolver (what the HTTP/UNDICI stack would use for a
  // SECOND resolution) now answers loopback — the rebinding flip.
  dns.lookup = (host, opts, cb) => {
    const c = typeof opts === 'function' ? opts : cb
    const all = opts && opts.all
    if (all) return c(null, [{ address: '127.0.0.1', family: 4 }])
    return c(null, '127.0.0.1', 4)
  }
  try {
    await assert.rejects(
      () => guard.safeFetch(`http://rebind.test:${port}/`, { signal: AbortSignal.timeout(2500) }),
      Error
    )
    assert.equal(hits, 0, 'safeFetch must dial the validated public address, never loopback')
  } finally {
    dns.promises.lookup = realPromises
    dns.lookup = realLookup
  }
})

test('pinned transport connects to the validated IP and preserves the Host header', async (t) => {
  assert.equal(typeof guard._pinnedTransport, 'function')
  const seenHosts = []
  const server = http.createServer((req, res) => { seenHosts.push(req.headers.host); res.end('pinned-ok') })
  await listen(server)
  t.after(() => server.close())
  const port = server.address().port
  // Callback resolver poisoned: if the transport re-resolved the name it
  // would dial PUBLIC (unreachable here) instead of the validated loopback
  // address passed in (unit-level: validation itself is covered above).
  const realLookup = dns.lookup
  dns.lookup = (host, opts, cb) => {
    const c = typeof opts === 'function' ? opts : cb
    if (opts && opts.all) return c(null, [{ address: PUBLIC, family: 4 }])
    return c(null, PUBLIC, 4)
  }
  try {
    const res = await guard._pinnedTransport(new URL(`http://rebind.test:${port}/path?q=1`), { method: 'GET', headers: { Accept: 'text/plain' } }, [{ address: '127.0.0.1', family: 4 }])
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'pinned-ok')
    assert.deepEqual(seenHosts, [`rebind.test:${port}`])
  } finally { dns.lookup = realLookup }
})

test('redirect hops are re-resolved, re-validated and re-pinned', async () => {
  assert.equal(typeof guard._setTransportForTest, 'function')
  const seen = []
  guard._setTransportForTest(async (u) => {
    seen.push(String(u))
    if (String(u) === 'http://8.8.8.8/b') return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:18001/api/sessions' } })
    return new Response('ok', { status: 200 })
  })
  try {
    await assert.rejects(() => guard.safeFetch('http://8.8.8.8/b', {}), /private network|local/)
    assert.ok(!seen.some((s) => s.includes('127.0.0.1')), 'transport never invoked for the private redirect target')
  } finally { guard._setTransportForTest(null) }
})

test('no pooled socket reuse: a later hop dials its own validated IP, not the pooled one', async (t) => {
  // Second origin on the same port via ::1 (IPv6 loopback): 127.0.0.2 is
  // bindable on Linux but not macOS, where listen fails EADDRNOTAVAIL —
  // and this promise never rejecting turned that failure into a hang.
  const mk = (ip, body) => new Promise((res, rej) => {
    const srv = http.createServer((req, r) => r.end(body))
    srv.once('error', rej)
    srv.listen(0, ip, () => res(srv))
  })
  const a = await mk('127.0.0.1', 'server-a')
  const b = await mk('::1', 'server-b')
  t.after(() => { a.close(); b.close() })
  const port = a.address().port
  b.close()
  await new Promise((res, rej) => { b.once('error', rej); b.listen(port, '::1', res) })
  const u = new URL(`http://rebind.test:${port}/`)
  const r1 = await guard._pinnedTransport(u, {}, [{ address: '127.0.0.1', family: 4 }])
  assert.equal(await r1.text(), 'server-a')
  const r2 = await guard._pinnedTransport(u, {}, [{ address: '::1', family: 6 }])
  assert.equal(await r2.text(), 'server-b', 'second hop must dial its validated address, not a pooled socket')
})
