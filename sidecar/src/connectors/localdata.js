"use strict"
/**
 * Local copies of a law source on the lawyer's own computer: a git clone
 * (legalize-dev), an official bulk download (German federal laws from
 * gesetze-im-internet.de), an opt-in community dump. Always from the
 * source itself, never through OpenLex, never passed on.
 *
 * The same four steps for every one, so /law can say them the same way:
 *   1. plan    — what would be downloaded and how big it is (asked first);
 *   2. start   — only with the lawyer's yes (confirm: true); runs in the
 *                background with progress (done / total, bytes);
 *   3. status  — what is on this computer, how big, last updated;
 *   4. remove  — deletes it from this computer.
 *
 * A connector offers this with
 *   local: {
 *     parts()                 → [{ part, label }]          what can be downloaded
 *     plan(part, opts)        → { part, label, bytes, estimate, from, licence, note? }
 *     run(part, { dir, opts, progress, signal })            does the download
 *     items()                 → [{ part, label, bytes, updated, stale, licence, history? }]
 *     remove?(part)                                         (default: delete its folder)
 *   }
 * Everything lives under <data folder>/law-data/<source>/<part>.
 */

const fs = require('fs')
const path = require('path')
const net = require('net')
const { SourceError, UA } = require('./http')

const root = () => path.join(require('../config').DATA_DIR, 'law-data')
const dirOf = (id, part = null) => path.join(root(), id, ...(part ? [String(part).toLowerCase().replace(/[^a-z0-9_-]/g, '_')] : []))

// Guard for raw download paths (item 232): revalidate every hop and cap bytes.
// Same pattern as web/guard.js safeFetch (and the item-229 connectors/http
// hardening in PR #291). Localhost/private literals are refused unless a test
// relaxes the private-host check via _setAllowPrivateForTest.
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024 // no expected size known: modest bound
// Callers that know the file size (rodata's release asset) pass expectedBytes:
// the cap is that size plus slack, so the confirmed download cannot balloon.
function capFor({ maxBytes, expectedBytes } = {}) {
  if (typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0) return maxBytes
  if (typeof expectedBytes === 'number' && Number.isFinite(expectedBytes) && expectedBytes > 0) return expectedBytes + Math.max(10 * 1024 * 1024, Math.ceil(expectedBytes * 0.25))
  return DEFAULT_MAX_BYTES
}
function cancelBody(res) { try { res?.body?.cancel?.().catch?.(() => {}) } catch { /* no body */ } }
const MAX_REDIRECTS = 5
let allowPrivateForTest = false
function _setAllowPrivateForTest(on) { allowPrivateForTest = !!on }
const LOOPBACK_ALIASES = new Set(['ip6-loopback', 'ip6-localhost', 'localhost.localdomain', 'broadcasthost'])
function hasUserinfoRaw(raw) { const m = String(raw).match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(.*)$/); return !!(m && m[1].split(/[\/?#]/)[0].includes('@')) }
function isMetadataHost(host) { return host === 'metadata' || host === 'metadata.google.com' || host === 'instance-data' || host === 'instance-data-compute' || host.endsWith('.instance-data') }
function urlProblem(raw) {
  let u; try { u = new URL(String(raw)) } catch { return { plain: 'address is not a valid URL', detail: String(raw).slice(0, 80) } }
  if (!['http:', 'https:'].includes(u.protocol)) return { plain: 'sent an address that is not secure (https)', detail: u.protocol }
  if (u.username || u.password || hasUserinfoRaw(raw)) return { plain: 'sent an address with a user name or password in it', detail: 'userinfo' }
  if (allowPrivateForTest) return null
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (!host) return { plain: 'sent an address without a host', detail: String(raw).slice(0, 80) }
  if (host === 'localhost' || LOOPBACK_ALIASES.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || isMetadataHost(host)) return { plain: 'sent an address inside this computer or network, which OpenLex will not use', detail: host }
  if (net.isIP(host) && require('../web/guard').privateIp(host)) return { plain: 'sent an address inside this computer or network, which OpenLex will not use', detail: host }
  return null
}
function assertUrl(raw, label = 'The source', viaRedirect = false) {
  const p = urlProblem(raw)
  if (!p) return
  if (viaRedirect && p.plain.startsWith('sent an address')) throw new SourceError(`${label} sent a redirect OpenLex will not follow (${p.plain.slice(5)}${p.detail ? `; ${p.detail}` : ''})`, 'bad')
  const plain = (p.plain === 'address is not a valid URL' || p.plain === 'sent an address without a host') ? (viaRedirect ? `${label} sent a redirect OpenLex cannot use` : `${label} ${p.plain}`) : `${label} ${p.plain}`
  throw new SourceError(plain, 'bad', p.detail)
}
async function fetchGuarded(url, { method = 'GET', headers = {}, signal, label = 'The source' } = {}) {
  let target = String(url)
  let currentHeaders = { ...headers }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertUrl(target, label, hop > 0)
    let res
    try { res = await fetch(target, { method, headers: { 'User-Agent': UA, ...currentHeaders }, redirect: 'manual', signal }) } catch (err) {
      if (signal?.aborted) throw err
      throw new SourceError(`${label} could not be reached (no internet connection, or the service is down)`, 'offline', String(err?.cause?.code || err.message))
    }
    const loc = [301,302,303,307,308].includes(res.status) ? res.headers.get('location') : null
    if (!loc) return { res, target }
    let next; try { next = new URL(loc, target) } catch { throw new SourceError(`${label} sent a redirect OpenLex cannot use`, 'bad', 'unparseable redirect') }
    assertUrl(next.href, label, true)
    cancelBody(res)
    if (hop === MAX_REDIRECTS) throw new SourceError(`${label} sent too many redirects`, 'bad', `${MAX_REDIRECTS} redirects`)
    // Credentials never follow a redirect to another origin.
    if (next.origin !== new URL(target).origin) {
      currentHeaders = Object.fromEntries(Object.entries(currentHeaders).filter(([k]) => !/authorization|cookie|api-key|x-api-key|apikey|access-key|x-auth-token|auth-token|mcp-session-id/i.test(k)))
    }
    target = next.href
    // 303 -> GET (never for HEAD probes); this guard only sends GET/HEAD.
    if (res.status === 303 && method !== 'GET' && method !== 'HEAD') method = 'GET'
  }
  throw new SourceError(`${label} sent too many redirects`, 'bad', `${MAX_REDIRECTS} redirects`)
}

/** "about 120 MB", "about 4 GB", "12 KB". */
function sizeWords(bytes, estimate = false) {
  const b = Number(bytes) || 0
  const units = [['GB', 1e9], ['MB', 1e6], ['KB', 1e3]]
  for (const [u, n] of units) if (b >= n) return `${estimate ? 'about ' : ''}${b >= 10 * n ? Math.round(b / n) : Math.round((b / n) * 10) / 10} ${u}`
  return `${b} bytes`
}

/** Bytes of everything under a folder (0 when there is none). */
function folderBytes(dir) {
  let total = 0
  const walk = (d) => {
    let list = []
    try { list = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of list) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else { try { total += fs.statSync(p).size } catch { /* gone */ } }
    }
  }
  walk(dir)
  return total
}

const jobs = new Map() // "id:part" → job
const view = (j) => (j ? { source: j.source, part: j.part, label: j.label, state: j.state, done: j.done, total: j.total, bytes: j.bytes, message: j.message, startedAt: j.startedAt, finishedAt: j.finishedAt || null, ...(j.error ? { error: j.error } : {}) } : null)

/** What a download would be (size, from where, licence); nothing is downloaded. */
async function plan(c, part, opts = {}) {
  if (!c.local) throw new SourceError(`${c.label} has nothing to download`, 'bad')
  const p = await c.local.plan(part, opts)
  return { source: c.id, ...p, size: sizeWords(p.bytes, p.estimate), dest: dirOf(c.id, p.part) }
}

/**
 * Start a download in the background. Refused without confirm: true (the
 * lawyer has seen the size and said yes). One at a time per part.
 */
function start(c, part, { confirm = false, opts = {} } = {}) {
  if (!c.local) throw new SourceError(`${c.label} has nothing to download`, 'bad')
  if (!confirm) throw new SourceError('Look at the size first and confirm the download', 'confirm')
  const key = `${c.id}:${part || ''}`
  const running = jobs.get(key)
  if (running && running.state === 'running') return view(running)
  const ac = new AbortController()
  const j = { source: c.id, part: part || null, label: `${c.label}${part ? ` (${part})` : ''}`, state: 'running', done: 0, total: null, bytes: 0, message: 'Starting…', startedAt: new Date().toISOString(), cancel: () => ac.abort() }
  jobs.set(key, j)
  const progress = (p = {}) => { for (const k of ['done', 'total', 'bytes', 'message']) if (p[k] !== undefined) j[k] = p[k] }
  const dir = dirOf(c.id, part)
  fs.mkdirSync(dir, { recursive: true })
  Promise.resolve()
    .then(() => c.local.run(part, { dir, opts, progress, signal: ac.signal }))
    .then(() => { j.state = 'done'; j.message = 'Done'; j.finishedAt = new Date().toISOString() })
    .catch((err) => {
      j.finishedAt = new Date().toISOString()
      if (ac.signal.aborted) { j.state = 'cancelled'; j.message = 'Stopped'; return }
      j.state = 'failed'
      j.error = err instanceof SourceError ? err.plain : `The download from ${c.label} did not finish`
      j.message = j.error
    })
  return view(j)
}

function status(c, part) {
  return view(jobs.get(`${c.id}:${part || ''}`))
}

function allJobs(c) {
  return [...jobs.values()].filter((j) => j.source === c.id).map(view)
}

function cancel(c, part) {
  const j = jobs.get(`${c.id}:${part || ''}`)
  if (j && j.state === 'running') j.cancel()
  return view(j)
}

/** Delete a local copy from this computer. */
async function remove(c, part) {
  if (!c.local) throw new SourceError(`${c.label} has nothing to remove`, 'bad')
  cancel(c, part)
  if (c.local.remove) await c.local.remove(part)
  else fs.rmSync(dirOf(c.id, part), { recursive: true, force: true })
  jobs.delete(`${c.id}:${part || ''}`)
  return { source: c.id, part: part || null, removed: true }
}

/** Download one file (streamed to disk, with bytes as they arrive). */
async function downloadFile(url, dest, { label = 'The source', onBytes = () => {}, signal, headers = {}, maxBytes, expectedBytes } = {}) {
  const { res } = await fetchGuarded(url, { method: 'GET', headers, signal, label })
  const cap = capFor({ maxBytes, expectedBytes })
  if (!res.ok) {
    cancelBody(res)
    throw new SourceError(res.status === 404 ? `${label} has no such file` : `${label} is not answering right now; try again later`, res.status === 404 ? 'notfound' : 'down', `HTTP ${res.status}`)
  }
  const declared = Number(res.headers?.get?.('content-length'))
  if (Number.isFinite(declared) && declared > cap) {
    cancelBody(res)
    throw new SourceError(`${label} sent an answer that is too large to read`, 'bad', `over ${cap} bytes`)
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  const out = fs.createWriteStream(tmp)
  let n = 0
  try {
    for await (const chunk of res.body) {
      n += chunk.length
      if (n > cap) throw new SourceError(`${label} sent an answer that is too large to read`, 'bad', `over ${cap} bytes`)
      onBytes(chunk.length, n)
      if (!out.write(chunk)) await new Promise((ok) => out.once('drain', ok))
    }
    await new Promise((ok, fail) => out.end((err) => (err ? fail(err) : ok())))
    fs.renameSync(tmp, dest)
  } catch (err) {
    cancelBody(res)
    out.destroy()
    if (!out.closed) await new Promise((ok) => out.once('close', ok))
    try { fs.rmSync(tmp, { force: true }) } catch { /* none */ }
    throw err
  }
  return n
}

/** Size of a file at a URL without downloading it (HEAD; null when the server does not say). */
async function remoteSize(url, { headers = {}, label = 'The source' } = {}) {
  try {
    const { res } = await fetchGuarded(url, { method: 'HEAD', headers, label, signal: AbortSignal.timeout(20000) })
    const n = Number(res.headers.get('content-length'))
    return res.ok && n > 0 ? n : null
  } catch { return null }
}

module.exports = { plan, start, status, allJobs, cancel, remove, dirOf, root, sizeWords, folderBytes, downloadFile, remoteSize, _reset: () => jobs.clear(), _setAllowPrivateForTest }
