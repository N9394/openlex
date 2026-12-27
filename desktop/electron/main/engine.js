/**
 * OpenLex engine for the desktop App — one local hub for App and Word.
 *
 * The engine is the Word sidecar's server (providers, data policy, matters,
 * firm library, workflows, connectors, web). If the Word plugin already
 * runs it, the App uses that instance; otherwise the App starts it with
 * Electron's own Node (ELECTRON_RUN_AS_NODE) and points it at the App's
 * llama proxy and Qdrant, so there is still only one model in memory.
 * Either way both front-ends talk to the same engine, offline.
 *
 * Starting it must survive a leftover engine from an older/crashed run:
 * a registered live engine is reused; an unregistered OpenLex engine on the
 * port is adopted when it accepts our hub token and otherwise stopped and
 * replaced; a port held by an unrelated program makes the engine move to
 * the next free port (and register its URL there, as sidecar.json is the
 * discovery file both App and Word use). A crashed start returns early with
 * the log tail instead of waiting 20s and leaving the window "engine off".
 */
const fs = require('fs')
const path = require('path')
const net = require('net')
const http = require('http')
const https = require('https')
const os = require('os')
const { spawn, execFile } = require('child_process')
const { readSidecar, ensureToken, DATA_DIR } = require('./hub-client')
const qdrantPorts = require('../sidecars/qdrant-ports')

const DEFAULT_PORT = 18001
const REG_PATH = path.join(DATA_DIR, 'run', 'sidecar.json')
const CERT_PATH = process.env.LEXVAULT_SIDECAR_CERT || path.join(os.homedir(), '.lexvault', 'certs', 'cert.pem')

let child = null

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const pidAlive = (pid) => {
  if (!(pid > 0)) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/** Can we bind 127.0.0.1:`port` right now? */
function canListen(port) {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.unref?.()
    s.once('error', () => resolve(false))
    s.listen({ port, host: '127.0.0.1', exclusive: true }, () => s.close(() => resolve(true)))
  })
}

/** First free loopback port from `start` (inclusive), else an OS-assigned one. */
async function findFreePort(start, tries = 40) {
  const first = Math.max(1024, Number(start) || DEFAULT_PORT)
  const last = Math.min(first + tries - 1, 65535)
  for (let port = first; port <= last; port++) {
    if (await canListen(port)) return port
  }
  return new Promise((resolve) => {
    const s = net.createServer()
    s.unref?.()
    s.once('error', () => resolve(null))
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port
      s.close(() => resolve(port))
    })
  })
}

async function waitPortFree(port, ms = 2500) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await canListen(port)) return true
    await sleep(100)
  }
  return canListen(port)
}

function readCert(ca) {
  if (!ca) return null
  try { return fs.readFileSync(ca) } catch { return null }
}

/** GET a small JSON document from loopback; null on any socket/protocol error. */
function probeJson(port, pathname, { protocol = 'http:', ca = null, headers = {}, timeout = 1500 } = {}) {
  return new Promise((resolve) => {
    const lib = protocol === 'https:' ? https : http
    const opts = { host: '127.0.0.1', port, path: pathname, method: 'GET', headers, timeout }
    if (protocol === 'https:') {
      const cert = readCert(ca)
      if (cert) { opts.ca = cert; opts.rejectUnauthorized = true }
      else opts.rejectUnauthorized = false // local health probe only; auth follows only after /health identifies OpenLex
    }
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    const req = lib.request(opts, (res) => {
      res.setEncoding('utf8')
      let data = ''
      res.on('data', (c) => { if (data.length < 65536) data += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(data) } catch { /* not json */ }
        done({ status: res.statusCode, json })
      })
    })
    req.on('timeout', () => { req.destroy(); done(null) })
    req.on('error', () => done(null))
    req.end()
  })
}

/** Is the port free, an OpenLex engine, or something else? */
async function probePort(port) {
  if (await canListen(port)) return { state: 'free' }
  for (const protocol of ['http:', 'https:']) {
    const ca = protocol === 'https:' && fs.existsSync(CERT_PATH) ? CERT_PATH : null
    const r = await probeJson(port, '/health', { protocol, ca })
    if (r?.status === 200 && r.json?.ok === true && typeof r.json?.sidecar === 'string') {
      return { state: 'openlex', protocol, ca }
    }
  }
  return { state: 'other' }
}

async function hubInfo(port, st) {
  const token = ensureToken()
  const r = await probeJson(port, '/api/hub/info', {
    protocol: st.protocol, ca: st.ca, headers: { Authorization: `Bearer ${token}` },
  })
  return r?.status === 200 && r.json && typeof r.json === 'object' ? r.json : null
}

function writeRegistry({ url, pid, version, ca }) {
  fs.mkdirSync(path.dirname(REG_PATH), { recursive: true, mode: 0o700 })
  fs.writeFileSync(REG_PATH, JSON.stringify({
    url, pid, version: version || null, ca: ca || null, adopted: true, startedAt: new Date().toISOString(),
  }, null, 2), { mode: 0o600 })
}

function execText(cmd, args, timeout = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : String(stdout || ''))
    })
  })
}

/** Who listens on TCP `port`: { pid, name, path, cmdline } or null. */
async function portOwner(port) {
  try {
    let pid = null
    if (process.platform === 'win32') {
      pid = qdrantPorts.parseNetstatWindows(await execText('netstat', ['-ano', '-p', 'TCP'], 5000) || '', port)
    } else {
      if (process.platform === 'linux') {
        try { pid = qdrantPorts.parseSsLinux(await execText('ss', ['-ltnp'], 3000) || '', port) } catch { /* fall through */ }
      }
      if (!pid) pid = qdrantPorts.parseLsof(await execText('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN'], 3000) || '')
    }
    if (!pid) return null
    const info = { pid, name: '', path: '', cmdline: '' }
    if (process.platform === 'win32') {
      const out = await execText('powershell', ['-NoProfile', '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}"; if ($p) { "$($p.Name)|$($p.ExecutablePath)|$($p.CommandLine)" }`], 5000)
      if (out) {
        const parts = out.trim().split('|')
        info.name = parts[0] || ''
        info.path = parts[1] || ''
        info.cmdline = parts.slice(2).join('|') || ''
      }
    } else if (process.platform === 'linux') {
      try { info.path = fs.readlinkSync(`/proc/${pid}/exe`) } catch { /* permission */ }
      try { info.cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() } catch { /* gone */ }
      info.name = info.path ? path.basename(info.path) : ''
      if (!info.cmdline && !info.name) {
        const out = await execText('ps', ['-ww', '-p', String(pid), '-o', 'comm=,args='], 3000)
        if (out) { info.cmdline = out.trim(); info.name = out.trim().split(/\s+/)[0] || '' }
      }
    } else {
      const out = await execText('ps', ['-ww', '-p', String(pid), '-o', 'comm=,args='], 3000)
      if (out) { info.cmdline = out.trim(); info.name = out.trim().split(/\s+/)[0] || '' }
    }
    return info
  } catch { return null }
}

/** Only kill processes we recognise as the OpenLex engine (never a stranger). */
function isOpenLexEngine(owner) {
  if (!owner) return false
  const cmd = String(owner.cmdline || '').toLowerCase()
  const exe = `${owner.name || ''} ${owner.path || ''}`.toLowerCase()
  if (/(^|[\\/\s])(?:[^\\/\s]+[\\/])*(?:sidecar[\\/](?:src[\\/]server\.js|bin[\\/]openlex\.js)|engine[\\/]server\.js)(?:$|\s)/.test(cmd)) return true
  if (/sidecar[\\/]bin[\\/]openlex\.js\s+serve/.test(cmd)) return true
  if (/openlex|lexvault/.test(exe) && /(engine|sidecar|serve)/.test(`${cmd} ${exe}`)) return true
  if (process.platform === 'win32' && /(^|[\\/])openlex(?:\.exe)?$/i.test(String(owner.name || owner.path || '').trim())) return true
  return false
}

async function stopPid(pid, port) {
  if (!pid || pid === process.pid || pid <= 1) return false
  try { process.kill(pid, 'SIGTERM') } catch (err) { if (err.code === 'ESRCH') return true }
  for (let i = 0; i < 20 && pidAlive(pid); i++) await sleep(100)
  if (!pidAlive(pid)) return true
  // Re-check before SIGKILL: the pid could have been recycled while waiting.
  const again = await portOwner(port).catch(() => null)
  if (!again || again.pid !== pid || !isOpenLexEngine(again)) return !pidAlive(pid)
  try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  for (let i = 0; i < 10 && pidAlive(pid); i++) await sleep(100)
  return !pidAlive(pid)
}

function fileTail(file, lines = 6) {
  try {
    const st = fs.statSync(file)
    const size = Math.min(st.size, 8192)
    if (!size) return ''
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(size)
    try { fs.readSync(fd, buf, 0, size, st.size - size) } finally { fs.closeSync(fd) }
    return buf.toString('utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-lines).join(' | ').slice(0, 600)
  } catch { return '' }
}

async function spawnEngineAndWait({ engineDir, logPath, llmProxy, qdrantUrl }, port) {
  const entry = path.join(engineDir, 'server.js')
  if (!fs.existsSync(entry)) return { ok: false, error: `engine missing at ${entry}` }
  const addinRoot = [path.join(engineDir, '..', 'add-in'), path.join(engineDir, '..', '..', 'add-in')].find((p) => fs.existsSync(path.join(p, 'taskpane.html')))
  const out = fs.openSync(logPath, 'a')
  let spawned
  try {
    spawned = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        // The App owns this engine's lifetime (stopEngine on quit) — the
        // Word/Outlook-aware shutdown must not stop it under the App.
        LEXVAULT_KEEPALIVE: '1',
        LEXVAULT_LLM_URL: llmProxy,
        LEXVAULT_QDRANT_URL: qdrantUrl,
        LEXVAULT_SIDECAR_PORT: String(port),
        ...(addinRoot ? { LEXVAULT_ADDIN_ROOT: addinRoot } : {}),
      },
      stdio: ['ignore', out, out],
      windowsHide: true,
    })
  } finally {
    // The child has its own copy; holding ours would leak a handle per start
    // and, on Windows, keep the log file (and its folder) from being deleted.
    fs.closeSync(out)
  }
  child = spawned
  let exited = null
  spawned.on('exit', (code, signal) => {
    exited = signal ? `signal ${signal}` : `code ${code}`
    console.log(`[engine] exited (${exited})`)
    if (child === spawned) child = null
  })
  spawned.on('error', (err) => { exited = err.message })

  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const reg = readSidecar()
    if (reg && reg.pid === spawned.pid) {
      console.log(`[engine] started at ${reg.url} (pid ${reg.pid})`)
      return { ok: true, reg, owned: true }
    }
    if (exited) break
    await sleep(150)
  }
  // Failed or timed out: clean up our child (if it is still around).
  if (child === spawned) stopEngine()
  else if (pidAlive(spawned.pid)) { try { spawned.kill() } catch { /* gone */ } }
  // Another sidecar may have registered while we spawned (e.g. Word opened): use it.
  const other = readSidecar()
  if (other) return { ok: true, reg: other, owned: false }
  const tail = fileTail(logPath)
  return { ok: false, error: `${exited ? `exited (${exited})` : 'did not start within 20s'}${tail ? `: ${tail}` : ''}` }
}

/**
 * @param {{ engineDir: string, logPath: string, llmProxy: string, qdrantUrl: string, port?: number }} opts
 * @returns {Promise<{ owned: boolean, url: string|null, error?: string }>}
 */
async function ensureEngine(opts) {
  const { engineDir, logPath, llmProxy, qdrantUrl } = opts
  if (!fs.existsSync(path.join(engineDir, 'server.js'))) {
    return { owned: false, url: null, error: `engine missing at ${path.join(engineDir, 'server.js')}` }
  }
  const existing = readSidecar()
  if (existing) return { owned: false, url: existing.url }

  const envPort = parseInt(process.env.LEXVAULT_SIDECAR_PORT || '', 10)
  const basePort = Number(opts.port) || envPort || DEFAULT_PORT
  let port = basePort

  const state = await probePort(port)
  if (state.state === 'openlex') {
    const info = await hubInfo(port, state)
    if (info) {
      const owner = await portOwner(port)
      if (owner?.pid) {
        writeRegistry({
          url: `${state.protocol}//127.0.0.1:${port}`,
          pid: owner.pid,
          version: info.version || null,
          ca: state.ca,
        })
        const reg = readSidecar()
        if (reg) {
          console.log(`[engine] using the running OpenLex engine at ${reg.url} (pid ${reg.pid})`)
          return { owned: false, url: reg.url }
        }
      }
    }
    // Unregistered engine that doesn't accept our hub token: a stale or
    // incompatible OpenLex process from an earlier/other install. Stop it
    // and start a clean one on the normal port; never touch other programs.
    const owner = await portOwner(port)
    if (owner?.pid && owner.pid !== process.pid && isOpenLexEngine(owner)) {
      console.log(`[engine] stopping stale OpenLex engine on port ${port} (pid ${owner.pid})`)
      if (await stopPid(owner.pid, port)) await waitPortFree(port, 2500)
    }
  } else if (state.state === 'other') {
    console.warn(`[engine] port ${port} is used by another program — starting the engine on another port`)
  }

  if (!(await canListen(port))) {
    const alt = await findFreePort(port + 1, 40)
    if (!alt) return { owned: false, url: null, error: `no free local port near ${port} for the engine` }
    console.log(`[engine] port ${port} is busy — starting the engine on port ${alt}`)
    port = alt
  }

  let r = await spawnEngineAndWait(opts, port)
  if (!r.ok && /EADDRINUSE|address already in use/i.test(r.error || '')) {
    // Port was taken between the check and the spawn: try the next free one.
    const alt = await findFreePort(port + 1, 40)
    if (alt) {
      console.warn(`[engine] port ${port} became busy — retrying on port ${alt}`)
      r = await spawnEngineAndWait(opts, alt)
    }
  }
  if (!r.ok) {
    return { owned: false, url: null, error: `engine did not start (${r.error}) — log: ${logPath}` }
  }
  return { owned: r.owned !== false, url: r.reg.url }
}

function stopEngine() {
  if (child) { try { child.kill() } catch { /* gone */ } child = null }
}

module.exports = { ensureEngine, stopEngine }
