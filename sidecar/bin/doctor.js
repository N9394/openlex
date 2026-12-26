"use strict"
/**
 * `openlex doctor`: the environment checks that explain why the engine does
 * not start, in plain words, with --json for a support ticket.
 *
 * Unlike `openlex status`, it needs no running engine. It never prints a
 * secret: provider keys are reported as set/not set (names only), and any
 * userinfo in a proxy URL is replaced with ***. The only request is the
 * loopback health probe of an engine that is already registered.
 *
 *   diagnose(opts) -> { ok, checks: [{ id, status, detail, action? }] }
 *   render(report) -> the human lines
 */

const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const http = require('http')
const https = require('https')

const MB = 1024 * 1024

function check(id, status, detail, action) {
  return { id, status, detail, ...(action ? { action } : {}) }
}

/** Replace URL userinfo (user:password@) anywhere in a string. */
function redact(value) {
  return String(value).replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1***@')
}

function readRegistry(dataDir) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'run', 'sidecar.json'), 'utf8')) } catch { return null }
}

/** Probe a registered engine on loopback; resolves (never rejects). */
function probeEngine(registry) {
  if (!registry || !registry.url) return Promise.resolve({ state: 'none' })
  try { process.kill(registry.pid, 0) } catch (err) { if (err.code !== 'EPERM') return Promise.resolve({ state: 'stale', pid: registry.pid }) }
  return new Promise((resolve) => {
    let u
    try { u = new URL('/health', registry.url) } catch { return resolve({ state: 'unreachable', url: registry.url, error: 'bad url' }) }
    const lib = u.protocol === 'https:' ? https : http
    let ca
    try { if (registry.ca && fs.existsSync(registry.ca)) ca = fs.readFileSync(registry.ca) } catch { /* none */ }
    const req = lib.get(u, { ca, timeout: 1500 }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(raw) } catch { /* not ours */ }
        resolve({ state: 'running', url: registry.url, version: json && json.sidecar ? json.sidecar : null })
      })
    })
    req.on('timeout', () => { req.destroy(); resolve({ state: 'timeout', url: registry.url }) })
    req.on('error', (err) => resolve({ state: 'unreachable', url: registry.url, error: err.code || err.message }))
  })
}

/** Is the TCP port free? Resolves false when something already listens. */
function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

/** Is `name` an executable file in PATH? */
function onPath(name, env = process.env) {
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const p = path.join(dir, name)
    try {
      fs.accessSync(p, fs.constants.X_OK)
      if (fs.statSync(p).isFile()) return true
    } catch { /* next */ }
  }
  return false
}

/** Top-level JSON files of the data dir that do not parse (a corrupt one breaks startup). */
function badJsonFiles(dataDir) {
  let names = []
  try { names = fs.readdirSync(dataDir).filter((n) => n.endsWith('.json')).sort() } catch { return { names: [], bad: [] } }
  const bad = []
  for (const n of names) {
    try { JSON.parse(fs.readFileSync(path.join(dataDir, n), 'utf8')) } catch { bad.push(n) }
  }
  return { names, bad }
}

/** Default provider-key check: env keys for all, one keychain read for the active provider. */
async function keyPresence(env) {
  const secrets = require('../src/secrets')
  const settings = require('../src/providers/settings')
  const { PROVIDERS } = require('../src/providers/catalog')
  const settingsFile = settings.load()
  const active = settingsFile && settingsFile.active ? settingsFile.active : null
  const ids = Object.keys(PROVIDERS).filter((id) => PROVIDERS[id].needsKey)
  const envKeys = ids.filter((id) => secrets.envKey(id))
  const activeHasKey = active && PROVIDERS[active] && PROVIDERS[active].needsKey ? await secrets.hasKey(active).catch(() => false) : null
  return { active, activeHasKey, envKeys }
}

async function diagnose(opts = {}) {
  const env = opts.env || process.env
  const dataDir = opts.dataDir || require('./client').DATA_DIR
  const port = opts.port !== undefined ? opts.port : Number(env.LEXVAULT_SIDECAR_PORT || 18001)
  const checks = []

  const major = Number(String(process.version).replace(/^v/, '').split('.')[0])
  checks.push(major >= 20
    ? check('node', 'ok', `${process.version}`)
    : check('node', 'fail', `${process.version} is too old`, 'OpenLex needs Node 20 or newer: https://nodejs.org'))

  checks.push(check('platform', 'ok', `${process.platform} ${process.arch}, ${os.cpus().length} CPU, ${Math.round(os.freemem() / MB)} MB free of ${Math.round(os.totalmem() / MB)} MB`))
  if (os.freemem() < 512 * MB) checks.push(check('memory', 'warn', `${Math.round(os.freemem() / MB)} MB free`, 'close other programs; a local model needs several GB'))

  let dirOk = false
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const probe = fs.mkdtempSync(path.join(dataDir, '.doctor-'))
    fs.rmdirSync(probe)
    dirOk = true
    const mode = fs.statSync(dataDir).mode & 0o777
    if (mode & 0o077) checks.push(check('data dir', 'warn', `${dataDir} is ${mode.toString(8)} (other users can read matter text)`, `chmod 700 ${dataDir}`))
    else checks.push(check('data dir', 'ok', dataDir))
  } catch (err) {
    checks.push(check('data dir', 'fail', `${dataDir}: ${err.code || err.message}`, 'choose a writable folder: OPENLEX_DATA_DIR=/path'))
  }

  if (dirOk) {
    try {
      const st = fs.statfsSync(dataDir)
      const freeMb = Math.round((st.bavail * st.bsize) / 1e6)
      if (freeMb < 128) checks.push(check('disk', 'fail', `${freeMb} MB free at ${dataDir}`, 'free space; local models need GBs'))
      else if (freeMb < 1024) checks.push(check('disk', 'warn', `${freeMb} MB free at ${dataDir}`, 'local models need several GB'))
      else checks.push(check('disk', 'ok', `${freeMb} MB free`))
    } catch (err) {
      checks.push(check('disk', 'warn', `could not read free space: ${err.code || err.message}`))
    }
  }

  const cfg = badJsonFiles(dataDir)
  if (cfg.bad.length) checks.push(check('config', 'fail', `invalid JSON: ${cfg.bad.join(', ')}`, 'fix or remove the file (it is rewritten on the next save)'))
  else checks.push(check('config', 'ok', cfg.names.length ? `${cfg.names.length} JSON file(s) parse` : 'no settings yet (defaults)'))

  const registry = opts.registry !== undefined ? opts.registry : readRegistry(dataDir)
  const eng = await (opts.probeEngine || probeEngine)(registry)
  if (eng.state === 'running') {
    checks.push(check('engine', 'ok', `running at ${eng.url}${eng.version ? ` (${eng.version})` : ''}`))
  } else {
    const free = await (opts.portFree || portFree)(port)
    if (eng.state === 'stale') checks.push(check('engine', 'warn', `registry points at pid ${eng.pid}, which is gone`, 'run `openlex serve` to start it again'))
    else if (!free) checks.push(check('engine', 'fail', `not running, and port ${port} is used by another program`, `stop it or set LEXVAULT_SIDECAR_PORT=<free port>`))
    else checks.push(check('engine', 'warn', 'not running', 'run `openlex serve`, or start the desktop app or Word add-in'))
  }

  const hasQdrant = opts.qdrantOnPath !== undefined ? opts.qdrantOnPath : onPath('qdrant', env)
  checks.push(hasQdrant
    ? check('qdrant', 'ok', 'found on PATH')
    : check('qdrant', 'warn', 'not on PATH', 'local law search needs the qdrant binary; the desktop app bundles it'))

  const keys = await (opts.keyPresence || keyPresence)(env)
  if (keys.active) {
    if (keys.activeHasKey === null) checks.push(check('provider', 'ok', `${keys.active}: no key needed`))
    else if (keys.activeHasKey) checks.push(check('provider', 'ok', `${keys.active}: key set${keys.envKeys.length ? `, ${keys.envKeys.length} key(s) from the environment` : ''}`))
    else checks.push(check('provider', 'warn', `${keys.active}: no key set`, `openlex key ${keys.active}`))
  } else {
    checks.push(check('provider', 'warn', 'no active provider chosen', 'openlex use PROVIDER'))
  }

  const proxyNames = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS']
  const proxySet = proxyNames.filter((n) => env[n]).map((n) => `${n}=${redact(env[n])}`)
  checks.push(proxySet.length ? check('proxy', 'ok', proxySet.join(', ')) : check('proxy', 'ok', 'no proxy environment set'))
  if (env.OPENLEX_ALLOW_INSECURE_TLS === '1' || env.LEXVAULT_ALLOW_INSECURE_TLS === '1') {
    checks.push(check('tls', 'warn', 'certificate verification is disabled (OPENLEX_ALLOW_INSECURE_TLS=1)', 'unset it unless this is a development machine'))
  } else if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    checks.push(check('tls', 'warn', 'NODE_TLS_REJECT_UNAUTHORIZED=0 is ignored by OpenLex (verification stays on)', 'unset it; use OPENLEX_ALLOW_INSECURE_TLS=1 only for development'))
  } else {
    checks.push(check('tls', 'ok', 'certificate verification on'))
  }

  return { ok: !checks.some((c) => c.status === 'fail'), checks }
}

function render(report) {
  const lines = ['openlex doctor']
  for (const c of report.checks) {
    lines.push(`  ${c.status.padEnd(4)} ${c.id.padEnd(9)} ${c.detail}`)
    if (c.action) lines.push(`             -> ${c.action}`)
  }
  lines.push(report.ok ? 'all checks passed' : 'some checks failed: fix the lines marked fail')
  return lines.join('\n')
}

module.exports = { diagnose, render, redact, onPath, _check: check }
