"use strict"
/**
 * Web access guard — every outbound web call from the agent goes through
 * here first.
 *
 * - Data policy: fetching a URL or running a site search sends the query
 *   (which may contain client facts) to the internet. It is treated like a
 *   cloud provider named "web": allowed only when the matter's policy
 *   allow-lists "web". Privileged matters stay offline.
 * - Network safety: only http(s) to public hosts. Loopback, private and
 *   link-local addresses are refused (a prompt-injected page must not be
 *   able to point the agent at the local sidecar or the office network).
 *   safeFetch resolves each hop once and pins the TCP connect to the
 *   validated IP (Host/SNI preserved), so a DNS-rebinding flip between
 *   check and connect cannot pivot the request to a private address.
 * - Every call is audited with the host only (never the path or query).
 */

const dns = require('dns').promises
const http = require('http')
const https = require('https')
const net = require('net')
const { Readable } = require('stream')
const policy = require('../policy')

function privateV4(ip) {
  const [a, b, c] = ip.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224
}

/** IPv6 → its 8 hextets (numbers), or null. Handles ::, and a dotted IPv4 tail. */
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

/**
 * True for addresses that are not on the public internet: loopback,
 * private, link-local, CGNAT, benchmarking, multicast — also when
 * an IPv4 address hides inside an IPv6 one (::ffff:7f00:1, ::127.0.0.1,
 * 64:ff9b::/96 NAT64, 2002::/16 6to4) and anything unparsable.
 */
function privateIp(ip) {
  if (net.isIPv4(ip)) return privateV4(ip)
  const h = hextets(String(ip))
  if (!h) return true
  const zeros = (n) => h.slice(0, n).every((x) => x === 0)
  if (zeros(8)) return true // ::
  if (zeros(7) && h[7] === 1) return true // ::1
  if (zeros(5) && (h[5] === 0xffff || h[5] === 0)) return privateV4(v4of(h[6], h[7])) // ::ffff:a.b.c.d, ::a.b.c.d
  if (zeros(4) && h[4] === 0xffff && h[5] === 0) return privateV4(v4of(h[6], h[7])) // ::ffff:0:a.b.c.d (NAT64-translated)
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) return true // 64:ff9b:1::/48 NAT64 local-use: never a public target
  if (h[0] === 0x64 && h[1] === 0xff9b) return privateV4(v4of(h[6], h[7])) // NAT64
  if (h[0] === 0x2002) return privateV4(v4of(h[1], h[2])) // 6to4
  if (h[0] === 0x2001 && h[1] === 0) return true // Teredo tunnelling prefix
  if ((h[0] & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
  if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true // link-local, site-local
  if ((h[0] & 0xff00) === 0xff00) return true // multicast
  return false
}

// Short DNS cache for standalone URL checks (assertPublicUrl, e.g. the
// browser's per-subresource re-check). It is NEVER used to connect:
// safeFetch resolves fresh, validates, and pins the connection to the
// validated addresses, so a flipped second answer (DNS rebinding) or a
// stale cache entry cannot steer the socket anywhere unchecked.
const dnsCache = new Map() // host → { addrs, at }
async function resolve(host) {
  const hit = dnsCache.get(host)
  if (hit && Date.now() - hit.at < 60000) return hit.addrs
  const addrs = (await dns.lookup(host, { all: true }).catch(() => [])).map((a) => a.address)
  dnsCache.set(host, { addrs, at: Date.now() })
  return addrs
}

/** Strips URL brackets from an IPv6 literal hostname. */
const bareHost = (h) => String(h).replace(/^\[|\]$/g, '')

/**
 * Resolve once and validate: returns [{ address, family }] for a host
 * whose every answer is a public address. Throws on no answer or any
 * private answer. This is the single resolution a pinned connect uses.
 */
async function resolveValidated(host) {
  const name = bareHost(host)
  const addrs = net.isIP(name) ? [{ address: name, family: net.isIP(name) }] : await dns.lookup(name, { all: true }).catch(() => [])
  if (!addrs.length) throw new Error(`cannot resolve ${name}`)
  if (addrs.some((a) => privateIp(a.address))) throw new Error(`refusing private network address for ${name}`)
  return addrs.map((a) => ({ address: a.address, family: a.family || net.isIP(a.address) }))
}

/**
 * A net.connect `lookup` that answers only with the already-validated
 * addresses, ignoring the hostname and any DNS state. Passing this to
 * http(s).request pins the socket to the checked IP while Host/SNI
 * still derive from the original hostname.
 */
function pinnedLookup(addrs) {
  const list = addrs.map((a) => (typeof a === 'string' ? { address: a, family: net.isIP(a) } : a))
  return (hostname, options, cb) => {
    const callback = typeof options === 'function' ? options : cb
    const want = options && options.family ? list.filter((a) => a.family === options.family) : list
    const pool = want.length ? want : list
    if (options && options.all) return callback(null, pool)
    return callback(null, pool[0].address, pool[0].family)
  }
}

let transportForTest = null
/** Test-only seam: replace the pinned transport (still validates first). */
function setTransportForTest(fn) { transportForTest = fn || null }

function headerEntries(headers) {
  if (!headers) return []
  if (typeof headers.forEach === 'function') { const out = []; headers.forEach((v, k) => out.push([k, v])); return out }
  if (Array.isArray(headers)) return headers.filter((e) => Array.isArray(e) && e.length >= 2).map(([k, v]) => [String(k), String(v)])
  return Object.entries(headers).map(([k, v]) => [k, String(v)])
}

/**
 * Pinned HTTP(S) transport returning a fetch-style Response: connects to
 * a validated address from `addrs` (via pinnedLookup) while the Host
 * header, TLS SNI and certificate name all come from the URL hostname.
 */
function pinnedTransport(u, init = {}, addrs) {
  const host = bareHost(u.hostname)
  const headers = {}
  for (const [k, v] of headerEntries(init.headers)) headers[k] = v
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) headers.Host = u.host
  let body = init.body
  if (body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) body = body.toString()
    else return Promise.reject(new Error(`unsupported request body type for pinned fetch: ${typeof body}`))
  }
  if (body != null && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['Content-Length'] = String(Buffer.isBuffer(body) || body instanceof Uint8Array ? body.length : Buffer.byteLength(body))
  }
  const isHttps = u.protocol === 'https:'
  return new Promise((resolveP, rejectP) => {
    const req = (isHttps ? https : http).request({
      protocol: u.protocol,
      hostname: host,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: init.method || 'GET',
      headers,
      agent: false, // no pooled socket reuse: every hop dials its own validated addresses
      lookup: pinnedLookup(addrs),
      ...(isHttps ? { servername: net.isIP(host) ? undefined : host } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    }, (res) => {
      const h = new Headers()
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const x of v) h.append(k, x)
        else if (v !== undefined) h.set(k, v)
      }
      const nullBody = [204, 205, 304].includes(res.statusCode) || init.method === 'HEAD'
      if (nullBody) { res.resume(); return resolveP(new Response(null, { status: res.statusCode, statusText: res.statusMessage, headers: h })) }
      resolveP(new Response(Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage, headers: h }))
    })
    req.on('error', rejectP)
    if (body != null) req.write(body)
    req.end()
  })
}

/**
 * Source terms that bind the agent's own browsing too (connectors/index.js
 * HOST_RULES): sites that forbid automated access (NJT, CyLaw,
 * lawlibrary.org.za, SAFLII), and RIS outside its night window.
 */
function siteRule(host) {
  try { return require('../connectors').hostRule(host) } catch { return null }
}

/** Parses raw into a URL and applies the non-DNS host rules. */
function checkHost(raw) {
  let u
  try { u = new URL(String(raw)) } catch { throw new Error(`invalid URL: ${raw}`) }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`only http(s) URLs are allowed (got ${u.protocol})`)
  const host = bareHost(u.hostname)
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new Error(`refusing local address ${host}`)
  const rule = siteRule(host)
  if (rule) throw new Error(rule)
  return u
}

/**
 * True for link-local addresses (169.254.0.0/16, fe80::/10), including an
 * IPv4 address hidden inside IPv6 forms (mapped, NAT64, 6to4). Link-local
 * is never routed beyond the local segment, and the cloud metadata
 * endpoints (169.254.169.254, 169.254.170.2) live there.
 */
function linkLocalIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = String(ip).split('.').map(Number)
    return a === 169 && b === 254
  }
  const h = hextets(String(ip))
  if (!h) return false
  const zeros = (n) => h.slice(0, n).every((x) => x === 0)
  if (zeros(5) && (h[5] === 0xffff || h[5] === 0)) return linkLocalIp(v4of(h[6], h[7]))
  if (zeros(4) && h[4] === 0xffff && h[5] === 0) return linkLocalIp(v4of(h[6], h[7]))
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) return linkLocalIp(v4of(h[3], h[4])) // NAT64 local-use embeds IPv4 here
  if (h[0] === 0x64 && h[1] === 0xff9b) return linkLocalIp(v4of(h[6], h[7]))
  if (h[0] === 0x2002) return linkLocalIp(v4of(h[1], h[2]))
  return (h[0] & 0xffc0) === 0xfe80
}

/**
 * Hostnames that name a cloud instance-metadata service wherever it
 * resolves (AWS/GCP/Alibaba/OpenStack spellings) — never a provider
 * base address. Bare host, already lowercased and dot-stripped.
 */
function isMetadataHost(host) {
  return host === 'metadata' || host === 'metadata.google.com' || host === 'instance-data' || host === 'instance-data-compute' || host.endsWith('.instance-data')
}

/** True when the URL authority carries userinfo — even empty (`http://@host/`). */
function hasUserinfo(raw) {
  const m = String(raw).match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(.*)$/)
  if (!m) return false
  return m[1].split(/[/?#]/)[0].includes('@')
}

/**
 * Synchronous, DNS-free form of assertPublicUrl for settings that are
 * validated before any request (provider baseUrls, item 166-G1): http(s)
 * only, no userinfo, no local names, and no literal private/loopback/
 * link-local/metadata address — including IPv4 hidden in IPv6, NAT64 and
 * 6to4 forms (the URL parser normalises integer/hex IPv4 spellings to
 * dotted form first). Hostnames are not resolved here; the async DNS
 * check stays in assertPublicUrl for the fetch/browser surfaces.
 */
function assertPublicLiteralUrl(raw) {
  let u
  try { u = new URL(String(raw)) } catch { throw new Error(`invalid URL: ${raw}`) }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`only http(s) URLs are allowed (got ${u.protocol})`)
  if (u.username || u.password || hasUserinfo(raw)) throw new Error('URLs with userinfo are not allowed')
  const host = bareHost(u.hostname).replace(/\.+$/, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || isMetadataHost(host)) throw new Error(`refusing local address ${host}`)
  if (net.isIP(host) && privateIp(host)) throw new Error(`refusing private network address for ${host}`)
  return u
}

/** Throws unless the URL is public http(s). Resolves DNS to catch names that point inside. */
async function assertPublicUrl(raw) {
  const u = checkHost(raw)
  const host = bareHost(u.hostname)
  const addrs = net.isIP(host) ? [host] : await resolve(host)
  if (!addrs.length) throw new Error(`cannot resolve ${host}`)
  if (addrs.some(privateIp)) throw new Error(`refusing private network address for ${host}`)
  return u
}

/** Policy gate for web access; audits host only. Returns null when allowed, else a message. */
function checkWeb(host, call) {
  const matter = policy.currentMatter()
  const decision = policy.check({ id: 'web', local: false }, matter)
  policy.audit({ provider: 'web', model: host, matter, call, decision: decision.allowed ? 'allowed' : 'blocked', ...(decision.allowed ? {} : { reason: decision.reason }) })
  return decision.allowed ? null : `BLOCKED by data policy: ${decision.reason}. Web access needs "web" allowed in Settings → Data policy.`
}

/** Firm hooks at the before_web decision point (hooks.js). Returns null when allowed, else a message. */
async function webHook(host, call, url) {
  const hooks = require('../hooks')
  if (!hooks.has('before_web')) return null
  const r = await hooks.run('before_web', { host, call, url: url ? String(url) : null, matterId: policy.currentMatter() })
  return r.decision === 'deny' ? `BLOCKED by firm rule: ${r.reason}` : null
}

/**
 * fetch() that re-checks every redirect hop against the public-address
 * guard (a public page must not bounce the request to 127.0.0.1 or the
 * office network). `check` false skips the guard for sources the firm set
 * up on its own network, but redirects are still followed by hand.
 */
async function safeFetch(url, init = {}, { check = true, maxRedirects = 5 } = {}) {
  let target = String(url)
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let res
    if (check) {
      // Resolve ONCE per hop, validate, and pin the connect to that exact
      // answer — the HTTP stack never re-resolves (DNS-rebinding TOCTOU).
      // Redirect hops loop back here, so every hop gets the same treatment.
      const u = checkHost(target)
      const addrs = await resolveValidated(bareHost(u.hostname))
      res = transportForTest ? await transportForTest(u, init, addrs) : await pinnedTransport(u, init, addrs)
    } else {
      // Firm-configured local sources: unchanged fetch behaviour.
      res = await fetch(target, { ...init, redirect: 'manual' })
    }
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (!loc) return res
    res.body?.cancel?.().catch?.(() => {})
    const next = new URL(loc, target)
    if (!['http:', 'https:'].includes(next.protocol)) throw new Error(`refusing redirect to ${next.protocol}`)
    // Credentials never follow a redirect to another site.
    if (next.origin !== new URL(target).origin && init.headers) {
      const entries = headerEntries(init.headers).filter(([k]) => !/^(authorization|cookie|x-api-key|api-key)$/i.test(k))
      init = { ...init, headers: Object.fromEntries(entries) }
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && init.method && init.method !== 'GET')) init = { ...init, method: 'GET', body: undefined }
    target = next.href
  }
  throw new Error('too many redirects')
}

module.exports = {
  assertPublicUrl, assertPublicLiteralUrl, linkLocalIp, isMetadataHost, hasUserinfo, checkWeb, webHook, privateIp, siteRule, safeFetch,
  // Test-only surface (see dns_pinning.test.js); not part of the public API.
  _resolveValidated: resolveValidated,
  _pinnedLookup: pinnedLookup,
  _pinnedTransport: pinnedTransport,
  _setTransportForTest: setTransportForTest,
}
