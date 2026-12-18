"use strict"
/**
 * Small HTTP helpers for law-source connectors: one User-Agent, a timeout,
 * and errors a lawyer can read ("could not be reached", "did not accept
 * your key") instead of stack traces.
 *
 * Every URL — the first hop and every redirect hop — is checked before
 * it is fetched (item 168 G1/G2, item 229): http(s) only, no userinfo,
 * and no literal loopback/private/link-local/metadata host (the address
 * rules are the shared web/guard ones, so an IPv4 hidden in IPv6, NAT64
 * and 6to4 spellings are refused too). Redirects are followed by hand
 * (never `redirect: 'follow'`), credentials are stripped when a
 * redirect crosses to another origin, and response bodies are capped
 * (`maxBytes`, default 10 MiB; the few PDF/ZIP callers pass
 * `BINARY_MAX_BYTES`) so a source cannot stream unbounded bytes into
 * memory — text(), json() and arrayBuffer() alike. The host check is over the address as written:
 * a public name that resolves to a private address at connect time is
 * not caught here (no DNS pinning on this helper).
 */

const net = require('net')

const UA = 'OpenLex (+https://github.com/N9394/openlex)'
const TIMEOUT_MS = 25000
const MAX_REDIRECTS = 5
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024
/** Cap for the callers that fetch a PDF/ZIP document, not a text answer. */
const BINARY_MAX_BYTES = 100 * 1024 * 1024

class SourceError extends Error {
  /** @param {string} plain one sentence for the lawyer; code: offline | down | key | limit | notfound | bad */
  constructor(plain, code = 'bad', detail = '') {
    super(detail ? `${plain} (${detail})` : plain)
    this.plain = plain
    this.code = code
  }
}

const OFFLINE_RE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|network|aborted|timeout/i

// Test-only seam (mirrors web/guard's transport seam and the settings
// baseUrl seam): the law suites point connectors at fake servers on
// 127.0.0.1 through env bases, which the host rule rightly refuses.
// It relaxes only the private/loopback/local-host refusal (literal
// addresses and local names) — never the scheme or userinfo rules —
// and is off unless a test turns it on.
let allowPrivateForTest = false
function _setAllowPrivateForTest(on) { allowPrivateForTest = !!on }

/** Stock loopback aliases (/etc/hosts): names for this computer, not a source. */
const LOOPBACK_ALIASES = new Set(['ip6-loopback', 'ip6-localhost', 'localhost.localdomain', 'broadcasthost'])

/** True when the URL authority carries userinfo — even empty (`http://@host/`). */
function hasUserinfoRaw(raw) {
  const m = String(raw).match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(.*)$/)
  if (!m) return false
  return m[1].split(/[/?#]/)[0].includes('@')
}

/** Hostnames that name a cloud instance-metadata service wherever they resolve. */
function isMetadataHost(host) {
  return host === 'metadata' || host === 'metadata.google.com' || host === 'instance-data' || host === 'instance-data-compute' || host.endsWith('.instance-data')
}

/** Why this connector URL breaks the rules, or null when it passes. */
function connectorUrlProblem(raw) {
  let u
  try { u = new URL(String(raw)) } catch { return { plain: 'address is not a valid URL', detail: '' } }
  if (!['http:', 'https:'].includes(u.protocol)) return { plain: 'sent an address that is not secure (https)', detail: u.protocol }
  if (u.username || u.password || hasUserinfoRaw(raw)) return { plain: 'sent an address with a user name or password in it', detail: 'userinfo' }
  if (allowPrivateForTest) return null
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host) return { plain: 'sent an address without a host', detail: String(raw).slice(0, 80) }
  if (host === 'localhost' || LOOPBACK_ALIASES.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || isMetadataHost(host)) {
    return { plain: 'sent an address inside this computer or network, which OpenLex will not use', detail: host }
  }
  if (net.isIP(host) && require('../web/guard').privateIp(host)) {
    return { plain: 'sent an address inside this computer or network, which OpenLex will not use', detail: host }
  }
  return null
}

/** Throws a SourceError unless `raw` is a connector URL OpenLex may fetch. */
function assertConnectorUrl(raw, label = 'The source', viaRedirect = false) {
  const problem = connectorUrlProblem(raw)
  if (!problem) return
  const where = viaRedirect ? 'sent a redirect OpenLex will not follow' : null
  if (where && problem.plain.startsWith('sent an address')) {
    throw new SourceError(`${label} ${where} (${problem.plain.slice(5)}${problem.detail ? `; ${problem.detail}` : ''})`, 'bad')
  }
  const plain = problem.plain === 'address is not a valid URL' || problem.plain === 'sent an address without a host'
    ? (viaRedirect ? `${label} sent a redirect OpenLex cannot use` : `${label} ${problem.plain}`)
    : `${label} ${problem.plain}`
  throw new SourceError(plain, 'bad', problem.detail)
}

/** The response body as bytes, refusing more than `maxBytes` (streamed when possible). */
async function readCappedBytes(res, origText, origArrayBuffer, maxBytes, label) {
  const tooLarge = () => new SourceError(`${label} sent an answer that is too large to read`, 'bad', `over ${maxBytes} bytes`)
  const declared = Number(res.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge()
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) { try { await reader.cancel() } catch { /* already gone */ } throw tooLarge() }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }
  if (origArrayBuffer) {
    const buf = Buffer.from(await origArrayBuffer())
    if (buf.length > maxBytes) throw tooLarge()
    return buf
  }
  const buf = Buffer.from(origText ? await origText() : await res.text())
  if (buf.length > maxBytes) throw tooLarge()
  return buf
}

/** The response body as text, refusing more than `maxBytes`. */
async function readCappedText(res, origText, maxBytes, label) {
  return (await readCappedBytes(res, origText, null, maxBytes, label)).toString('utf8')
}

/**
 * Caps a successful response: its text()/json()/arrayBuffer() refuse
 * bodies over maxBytes (one memoized capped read behind all three),
 * so every connector read — getText/getJson, the callers that read
 * res.text()/res.json() themselves, and the PDF/ZIP callers that
 * read arrayBuffer() — is bounded. An invalid maxBytes falls back
 * to the default cap rather than disabling it.
 */
function capResponse(res, maxBytes, label) {
  if (!res) return res
  const cap = (typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0) ? maxBytes : DEFAULT_MAX_BYTES
  const declared = Number(res.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > cap) {
    throw new SourceError(`${label} sent an answer that is too large to read`, 'bad', `over ${cap} bytes`)
  }
  const origText = typeof res.text === 'function' ? res.text.bind(res) : null
  const origArrayBuffer = typeof res.arrayBuffer === 'function' ? res.arrayBuffer.bind(res) : null
  let bytesPromise = null
  const cappedBytes = () => (bytesPromise ??= readCappedBytes(res, origText, origArrayBuffer, cap, label))
  const cappedText = async () => (await cappedBytes()).toString('utf8')
  try { res.text = cappedText } catch { /* frozen response: content-length check above still applies */ }
  try { res.json = async () => JSON.parse(await cappedText()) } catch { /* as above */ }
  try { res.arrayBuffer = async () => { const b = await cappedBytes(); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) } } catch { /* as above */ }
  return res
}

function statusError(res, label) {
  const s = res.status
  if (s === 401 || s === 403) return new SourceError(`${label} did not accept the key`, 'key', `HTTP ${s}`)
  if (s === 404) return new SourceError(`${label} has no such document`, 'notfound', `HTTP ${s}`)
  if (s === 429) return new SourceError(`${label} says the limit of searches is reached for now`, 'limit', `HTTP ${s}`)
  if (s >= 500) return new SourceError(`${label} is not answering right now; try again later`, 'down', `HTTP ${s}`)
  return new SourceError(`${label} refused the request`, 'bad', `HTTP ${s}`)
}

async function fetchOnce(url, { label, method, headers, body, redirect, timeoutMs }) {
  try {
    return await fetch(url, { method, headers: { 'User-Agent': UA, ...headers }, body, redirect, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const why = String(err?.cause?.code || err?.name || err?.message || err)
    if (OFFLINE_RE.test(why) || OFFLINE_RE.test(String(err?.message))) throw new SourceError(`${label} could not be reached (no internet connection, or the service is down)`, 'offline', why)
    throw new SourceError(`${label} could not be reached`, 'offline', why)
  }
}

const CREDENTIAL_HEADER = /authorization|cookie|api-key|access-key|mcp-session-id/i
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * fetch() with a timeout; network failures and HTTP errors become
 * SourceErrors. With the default redirect mode the hops are followed
 * by hand (max 5), each re-checked by assertConnectorUrl, with
 * credentials stripped on a cross-origin hop; an explicit
 * `redirect: 'manual'`/`'error'` keeps the old pass-through. The
 * successful response's body is capped at `maxBytes`.
 */
async function request(url, { label = 'The source', method = 'GET', headers = {}, body, timeoutMs = TIMEOUT_MS, redirect = 'follow', maxBytes = DEFAULT_MAX_BYTES } = {}) {
  assertConnectorUrl(url, label)
  if (redirect !== 'follow') {
    const res = await fetchOnce(url, { label, method, headers, body, redirect, timeoutMs })
    if (!res.ok) throw statusError(res, label)
    return capResponse(res, maxBytes, label)
  }
  let target = String(url)
  let curMethod = method
  let curBody = body
  let curHeaders = { ...headers }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertConnectorUrl(target, label, hop > 0)
    const res = await fetchOnce(target, { label, method: curMethod, headers: curHeaders, body: curBody, redirect: 'manual', timeoutMs })
    const loc = REDIRECT_STATUSES.has(res.status) ? res.headers.get('location') : null
    if (!loc) {
      if (!res.ok) throw statusError(res, label)
      return capResponse(res, maxBytes, label)
    }
    let next
    try { next = new URL(loc, target) } catch { throw new SourceError(`${label} sent a redirect OpenLex cannot use`, 'bad', 'unparseable redirect') }
    assertConnectorUrl(next.href, label, true)
    try { res.body?.cancel?.().catch?.(() => {}) } catch { /* stub responses have no body */ }
    if (hop === MAX_REDIRECTS) throw new SourceError(`${label} sent too many redirects`, 'bad', `${MAX_REDIRECTS} redirects`)
    // Credentials never follow a redirect to another site.
    if (next.origin !== new URL(target).origin) {
      curHeaders = Object.fromEntries(Object.entries(curHeaders).filter(([k]) => !CREDENTIAL_HEADER.test(k)))
    }
    if ((res.status === 303 && !/^HEAD$/i.test(curMethod)) || ((res.status === 301 || res.status === 302) && !/^(GET|HEAD)$/i.test(curMethod))) {
      curMethod = 'GET'
      curBody = undefined
      curHeaders = Object.fromEntries(Object.entries(curHeaders).filter(([k]) => !/^(content-type|content-length)$/i.test(k)))
    }
    target = next.href
  }
  throw new SourceError(`${label} sent too many redirects`, 'bad', `${MAX_REDIRECTS} redirects`)
}

async function getJson(url, opts = {}) {
  const res = await request(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } })
  try { return await res.json() } catch (err) {
    if (err instanceof SourceError) throw err
    throw new SourceError(`${opts.label || 'The source'} sent an answer OpenLex cannot read`, 'bad', 'not JSON')
  }
}

async function getText(url, opts = {}) {
  const res = await request(url, opts)
  return res.text()
}

/** HTML → readable text (shared with the EUR-Lex adapter); Windows line ends count as one. */
function htmlToText(html) {
  return require('../web/eurlex').htmlToText(String(html).replace(/\r\n?/g, '\n'))
}

const strip = (s) => String(s ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()

module.exports = { request, getJson, getText, htmlToText, strip, SourceError, UA, assertConnectorUrl, connectorUrlProblem, readCappedText, readCappedBytes, DEFAULT_MAX_BYTES, BINARY_MAX_BYTES, MAX_REDIRECTS, _setAllowPrivateForTest }
