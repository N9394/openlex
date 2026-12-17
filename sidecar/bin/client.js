"use strict"
/**
 * Talking to the local OpenLex engine from a terminal: find it through
 * ~/.lexvault/run/sidecar.json, send JSON requests, read streamed (SSE)
 * events, and start it in the background when it isn't running.
 *
 * Shared by the `openlex` CLI (bin/openlex.js) and the terminal app (tui/).
 */

const { tlsRejectUnauthorized } = require('../src/tls_policy') // first: fail-closed TLS policy for CLI/TUI processes (620c8e778523)
const fs = require('fs')
const os = require('os')
const path = require('path')
const https = require('https')
const http = require('http')
const { spawn, execFile, execFileSync } = require('child_process')

const DATA_DIR = process.env.OPENLEX_DATA_DIR || process.env.LEXVAULT_DATA_DIR || path.join(os.homedir(), '.lexvault')
const REG = path.join(DATA_DIR, 'run', 'sidecar.json')
const LOG_DIR = path.join(DATA_DIR, 'logs')

// How this program names itself to the engine (hub events say who changed what).
let clientName = 'cli'
function setClientName(name) { clientName = String(name || 'cli') }

function engine() {
  let reg
  try { reg = JSON.parse(fs.readFileSync(REG, 'utf8')) } catch {
    throw new Error('OpenLex engine is not running — open Word with the add-in, start the desktop app, or run `openlex serve`.')
  }
  // EPERM: alive, but another user's process.
  try { process.kill(reg.pid, 0) } catch (err) { if (err.code !== 'EPERM') throw new Error(`engine registry is stale (pid ${reg.pid} is gone) — start the engine again`) }
  const ca = reg.ca && fs.existsSync(reg.ca) ? fs.readFileSync(reg.ca) : undefined
  return { url: reg.url, ca, version: reg.version }
}

/** The hub token (~/.lexvault/run/hub.token, same OS user), or null when unreadable. The engine needs it for every POST. */
function hubToken() {
  try { return fs.readFileSync(path.join(DATA_DIR, 'run', 'hub.token'), 'utf8').trim() || null } catch { return null }
}

/**
 * One request to the engine. With onEvent the response is read as SSE and
 * every event is handed over as it arrives; `signal` aborts the request.
 * Sends the hub token when the file is readable (explicit headers win).
 */
function request(method, pathname, body, { onEvent, signal, headers = {} } = {}) {
  const { url, ca } = engine()
  const u = new URL(pathname, url)
  const lib = u.protocol === 'https:' ? https : http
  const data = body ? Buffer.from(JSON.stringify(body)) : null
  return new Promise((resolve, reject) => {
    const req = lib.request(u, {
      method,
      ca,
      rejectUnauthorized: ca ? true : tlsRejectUnauthorized(),
      signal,
      headers: { Accept: onEvent ? 'text/event-stream' : 'application/json', 'X-OpenLex-Client': clientName, ...(hubToken() ? { Authorization: `Bearer ${hubToken()}` } : {}), ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) },
    }, (res) => {
      res.setEncoding('utf8')
      if (onEvent) {
        let buf = ''
        res.on('data', (chunk) => {
          buf += chunk
          let i
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i).replace(/^data:\s*/gm, '')
            buf = buf.slice(i + 2)
            try { onEvent(JSON.parse(frame)) } catch { /* keep-alive / partial */ }
          }
        })
        res.on('end', () => resolve(null))
        res.on('error', (err) => (signal?.aborted ? resolve(null) : reject(err)))
        return
      }
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        let json = null
        try { json = raw ? JSON.parse(raw) : null } catch { /* not JSON */ }
        if (res.statusCode >= 400) return reject(Object.assign(new Error(json?.error || `HTTP ${res.statusCode}`), { status: res.statusCode }))
        resolve(json)
      })
    })
    req.on('error', (err) => {
      if (signal?.aborted) return resolve(null)
      reject(Object.assign(new Error(`cannot reach the engine at ${url}: ${err.message}`), { code: err.code }))
    })
    if (data) req.write(data)
    req.end()
  })
}

/**
 * Follow the hub (provider-changed, policy-changed, matter-changed,
 * permissions-changed …) until `signal` aborts; reconnects after a drop.
 * Needs the hub token (~/.lexvault/run/hub.token, same OS user).
 */
async function followHub(onEvent, signal) {
  while (!signal?.aborted) {
    try {
      const token = hubToken()
      await request('GET', '/api/hub/events', null, { onEvent, signal, headers: { Authorization: `Bearer ${token}` } })
    } catch { /* engine restarting or no token yet */ }
    if (signal?.aborted) return
    await new Promise((r) => { const t = setTimeout(r, 3000); t.unref?.(); signal?.addEventListener?.('abort', () => { clearTimeout(t); r() }, { once: true }) })
  }
}

/** True when the registry points at a live engine that answers /health. */
async function engineUp() {
  try { engine() } catch { return false }
  try { await request('GET', '/health'); return true } catch { return false }
}

/**
 * Make sure an engine is running: if not, start `openlex serve` detached in
 * the background (output to logs/engine.log) and wait for it to come up.
 * Resolves { started } or throws after timeoutMs.
 */
async function ensureEngine({ timeoutMs = 20000, onWaiting } = {}) {
  if (await engineUp()) return { started: false }
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const log = fs.openSync(path.join(LOG_DIR, 'engine.log'), 'a')
  const child = spawn(process.execPath, [path.join(__dirname, 'openlex.js'), 'serve'], {
    detached: true,
    stdio: ['ignore', log, log],
    env: process.env,
    windowsHide: true,
  })
  child.unref()
  fs.closeSync(log)
  onWaiting?.()
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250))
    if (await engineUp()) return { started: true }
    if (child.exitCode !== null) break
  }
  throw new Error(`the engine did not start (details in ${path.join(LOG_DIR, 'engine.log')})`)
}

/**
 * Ask the running engine to shut down (it removes its registry on exit).
 * Windows has no SIGTERM: process.kill ends the engine at once, so its own
 * shutdown (stopping a local model or Qdrant it started, removing the
 * registry) never runs. There the whole process tree is ended instead and
 * the registry removed here.
 */
function stopEngine() {
  let pid
  try { pid = JSON.parse(fs.readFileSync(REG, 'utf8')).pid } catch { return /* already gone */ }
  if (!Number.isInteger(pid) || pid <= 0) return
  if (process.platform !== 'win32') { try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ } return }
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 }) } catch { /* already gone */ }
  try { if (JSON.parse(fs.readFileSync(REG, 'utf8')).pid === pid) fs.rmSync(REG, { force: true }) } catch { /* gone */ }
}

/**
 * Open a file or folder with the system's default app. Windows: not
 * `cmd /c start`, which runs a file name containing & as a command and
 * expands %…%; PowerShell's Invoke-Item gets the path through the
 * environment, so nothing in it is parsed.
 */
function openPath(target) {
  return new Promise((resolve, reject) => {
    const [cmd, args, env] = process.platform === 'darwin' ? ['open', [target]]
      : process.platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Invoke-Item -LiteralPath $env:OPENLEX_OPEN_PATH'], { ...process.env, OPENLEX_OPEN_PATH: target }]
        : ['xdg-open', [target]]
    execFile(cmd, args, { windowsHide: true, env }, (err) => (err ? reject(err) : resolve()))
  })
}

module.exports = { DATA_DIR, REG, LOG_DIR, engine, request, followHub, hubToken, setClientName, engineUp, ensureEngine, stopEngine, openPath }
