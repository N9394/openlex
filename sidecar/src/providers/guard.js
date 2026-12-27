"use strict"
/**
 * Provider transport guard (item 235): resolve-validate-connect for provider
 * baseUrl calls. A public-looking hostname that resolves to a private /
 * loopback / link-local / metadata address at connect time must never
 * receive the provider API key. Reuses the same private-address rules as
 * web/guard.js but is a self-contained module so the provider adapters do
 * not have to import the web subsystem.
 *
 * Test-only seam: _setAllowPrivateForTest(on) relaxes the private check
 * for literal loopback (so the declared-local `local-server` style and
 * fake providers in tests can be exercised), matching the seam pattern
 * used by web/guard safeFetch and localdata.
 * _setResolveOverride(fn) replaces DNS resolution entirely for tests.
 */

const dns = require('dns').promises
const net = require('net')

let allowPrivateForTest = false
function _setAllowPrivateForTest(on) { allowPrivateForTest = !!on }

// IPv4 private/loopback/link-local/metadata ranges (same set as web/guard).
function privateV4(ip) {
  const [a, b, c] = ip.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
}

/** IPv6 → 8 hextets (numbers), or null. Handles :: and dotted IPv4 tails. */
function hextets(ip) {
  let v = ip.toLowerCase().replace(/%.*$/, '')
  const tail = v.match(/(\d+\.\d+\.\d+\.\d+)$/)
  if (tail) {
    if (!net.isIPv4(tail[1])) return null
    const [a, b, c, d] = tail[1].split('.').map(Number)
    v = v.slice(0, -tail[1].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16)
  }
  const halves = v.split('::')
  if (halves.length > 2) return null
  const part = (x) => (x ? x.split(':') : [])
  const head = part(halves[0])
  const rest = halves.length === 2 ? part(halves[1]) : []
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0
  if (fill < 0) return null
  const all = [...head, ...Array(fill).fill('0'), ...rest]
  if (all.length !== 8 || all.some((h) => !/^[0-9a-f]{1,4}$/.test(h))) return null
  return all.map((h) => parseInt(h, 16))
}

const v4of = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`

function privateIp(ip) {
  if (net.isIPv4(ip)) return privateV4(ip)
  if (ip === '::1') return true
  if (ip === '::') return true
  const hs = hextets(ip)
  if (!hs) return true
  if (hs[0] === 0 && hs[1] === 0 && hs[2] === 0 && hs[3] === 0 && hs[4] === 0 && (hs[5] === 0xffff || hs[5] === 0)) {
    const v4 = v4of(hs[6], hs[7])
    if (net.isIPv4(v4)) return privateV4(v4)
    return true
  }
  if (hs[0] === 0x0064 && hs[1] === 0xff9b) {
    const v4 = v4of(hs[6], hs[7])
    if (net.isIPv4(v4)) return privateV4(v4)
    return true
  }
  if ((hs[0] & 0xffc0) === 0x2001 && hs[1] === 0x0000) {
    const v4 = v4of(~hs[6] & 0xffff, ~hs[7] & 0xffff)
    if (net.isIPv4(v4)) return privateV4(v4)
    return true
  }
  if ((hs[0] & 0xfffe) === 0x2002) {
    const v4 = v4of(hs[1] >> 8, hs[1] & 0xff, hs[2] >> 8, hs[2] & 0xff)
    if (net.isIPv4(v4)) return privateV4(v4)
    return true
  }
  if ((hs[0] & 0xfe00) === 0xfc00) return true
  if ((hs[0] & 0xffc0) === 0xfe80) return true
  if (hs[0] >= 0xff00) return true
  return false
}

const LOOPBACK_NAMES = new Set(['localhost', 'ip6-localhost', 'ip6-loopback'])
const METADATA_NAMES = new Set(['metadata', 'metadata.google.com', 'instance-data', 'instance-data-compute'])

function isMetadataHost(host) {
  return METADATA_NAMES.has(host) || host.endsWith('.instance-data')
}

let resolveOverride = null
function _setResolveOverride(fn) { resolveOverride = fn }

async function resolveAll(host) {
  if (resolveOverride) return resolveOverride(host)
  try { return (await dns.lookup(host, { all: true })).map((a) => a.address) } catch { return [] }
}

function urlHost(raw) {
  let u
  try { u = new URL(String(raw)) } catch { return null }
  return u
}

async function assertPublicProviderUrl(raw, { allowPrivate = false } = {}) {
  const u = urlHost(raw)
  if (!u) throw new Error(`invalid URL: ${raw}`)
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`only http(s) URLs are allowed (got ${u.protocol})`)
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host) throw new Error('missing host')
  if (u.username || u.password) throw new Error('userinfo in URL is not allowed')
  // Literal loopback addresses are intentional local usage (the user
  // explicitly pointed at 127.0.0.1); only hostnames that resolve to a
  // private address are the DNS-rebinding threat this guard exists for.
  const literalLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  if (literalLoopback) allowPrivate = true
  if (host === 'localhost' || LOOPBACK_NAMES.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || isMetadataHost(host)) {
    if (!(allowPrivate || allowPrivateForTest)) throw new Error(`refusing local address ${host}`)
  }
  const addrs = await resolveAll(host)
  if (allowPrivate || allowPrivateForTest) return u
  if (!addrs.length) throw new Error(`cannot resolve ${host}`)
  if (addrs.some(privateIp)) throw new Error(`refusing private network address for ${host} (${addrs.join(',')})`)
  return u
}

async function guardedFetch(url, init = {}, { allowPrivate = false } = {}) {
  await assertPublicProviderUrl(url, { allowPrivate })
  const res = await fetch(url, { ...init, redirect: 'manual' })
  return res
}

module.exports = {
  assertPublicProviderUrl, guardedFetch, privateIp, _setAllowPrivateForTest, _setResolveOverride,
}