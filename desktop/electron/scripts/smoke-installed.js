#!/usr/bin/env node
/**
 * Smoke test of an INSTALLED OpenLex desktop build (Windows NSIS installer).
 *
 *   node scripts/smoke-installed.js --installer=<setup.exe> --sha256=<hex> [--version=0.3.4] [--out=smoke-out]
 *   node scripts/smoke-installed.js --engine=<engine dir> [--out=smoke-out]   rehearsal, any OS
 *
 * Installer mode, one PASS/FAIL per step, all kept in the JSON report:
 *   1 installer    the file's SHA-256 is the pinned one
 *   2 install      the NSIS installer runs silently (/S) and exits 0
 *   3 files        OpenLex.exe, the openlex.cmd shim and the bundled engine are installed
 *   4 launch       the app starts; its engine answers /health and Qdrant answers /healthz
 *   5 stub answer  a fake OpenAI-compatible model is configured through the engine
 *                  API; one synthetic question gets its answer back (no real model)
 *   6 persistence  providers.json and the session JSONL are on disk, with content
 *   7 restart      the app is killed and started again: provider and conversation
 *                  are read back through the API
 *   8 quit         the app process tree is gone
 *
 * Engine mode runs steps 5-7 against `node <engine>/src/server.js` only (no
 * app, no Qdrant): it is a fast rehearsal of the API and persistence logic.
 *
 * It never claims GUI, Word or Lotus coverage: no window is inspected and no
 * real model runs. Everything is synthetic and local.
 */
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const net = require('net')
const crypto = require('crypto')
const { spawn, spawnSync } = require('child_process')

const SESSION_ID = 'smoke-session'
const MARKER = 'STUB_OK'

const arg = (k, d = null) => {
  const hit = process.argv.find((x) => x.startsWith(`--${k}=`))
  return hit ? hit.slice(k.length + 3) : d
}
const has = (k) => process.argv.some((x) => x === `--${k}` || x.startsWith(`--${k}=`))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const OUT = path.resolve(arg('out') || 'smoke-out')
const REPORT = { startedAt: new Date().toISOString(), platform: process.platform, node: process.version, steps: [] }
const cleanups = []

function record(name, status, detail, ms) {
  REPORT.steps.push({ name, status, ...(detail ? { detail } : {}), ms })
  const line = `${status} ${name}${detail ? `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`
  console.log(line)
  return line
}

async function step(name, fn) {
  const t0 = Date.now()
  try {
    const detail = await fn()
    record(name, 'PASS', detail, Date.now() - t0)
    return detail
  } catch (err) {
    record(name, 'FAIL', err.message, Date.now() - t0)
    throw err
  }
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    const s = fs.createReadStream(file)
    s.on('error', reject)
    s.on('data', (c) => h.update(c))
    s.on('end', () => resolve(h.digest('hex')))
  })
}

function get(url, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let body = ''
      res.on('data', (d) => { body += d })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
}

function request(method, url, body, headers = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = http.request(url, {
      method,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers },
      timeout: timeoutMs,
    }, (res) => {
      let raw = ''
      res.on('data', (d) => { raw += d })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(raw) } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body: raw, json })
      })
    })
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs} ms: ${method} ${url}`)))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function waitFor(fn, ms, onTick = null) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    if (onTick) onTick()
    await sleep(500)
  }
  return null
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.unref()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
  })
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.once('listening', () => s.close(() => resolve(true)))
    s.listen(port, '127.0.0.1')
  })
}

function tail(file, n = 60) {
  try { return fs.readFileSync(file, 'utf8').split('\n').slice(-n).join('\n') } catch { return '(no log)' }
}

function copyEvidence(from, to) {
  try {
    if (!fs.existsSync(from)) return null
    const dst = path.join(OUT, to)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(from, dst)
    return { file: to, bytes: fs.statSync(dst).size }
  } catch { return null }
}

// ── the fake model ──────────────────────────────────────────────────────────
// OpenAI-compatible: POST */chat/completions answers (streamed when asked),
// GET */models lists one model. It records every request it sees.
function startStubModel() {
  const seen = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (req.method === 'GET' && /\/models$/.test(req.url)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-1', object: 'model' }], models: [{ name: 'stub-1', model: 'stub-1' }] }))
      }
      let body = {}
      try { body = JSON.parse(raw || '{}') } catch { /* empty */ }
      const prompt = (body.messages || []).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n')
      seen.push({ at: new Date().toISOString(), url: req.url, stream: !!body.stream, prompt: prompt.slice(0, 4000) })
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: MARKER } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'stub', object: 'chat.completion', model: 'stub-1',
        choices: [{ index: 0, message: { role: 'assistant', content: MARKER }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      cleanups.push(() => new Promise((r) => server.close(() => r())))
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(() => r())) })
    })
  })
}

// ── the engine exercise (steps 5-7), shared by installer and engine mode ────
async function hubHeaders(dataDir) {
  const token = await waitFor(() => {
    try {
      const t = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim()
      return /^[a-f0-9]{64}$/.test(t) ? t : null
    } catch { return null }
  }, 30000)
  if (!token) throw new Error(`no hub.token under ${dataDir}/run`)
  return { authorization: `Bearer ${token}`, 'x-openlex-client': 'smoke' }
}

async function configureStubProvider(port, headers, stub) {
  let r = await request('POST', `http://127.0.0.1:${port}/api/providers`, {
    provider: 'local-server',
    overrides: { baseUrl: `${stub.url}/v1`, model: 'stub-1', nativeTools: false },
  }, headers)
  if (r.status !== 200) throw new Error(`configure provider: HTTP ${r.status} ${r.body.slice(0, 300)}`)
  r = await request('POST', `http://127.0.0.1:${port}/api/providers`, { active: 'local-server' }, headers)
  if (r.status !== 200) throw new Error(`activate provider: HTTP ${r.status} ${r.body.slice(0, 300)}`)
  return r.json
}

function parseSse(raw) {
  const events = []
  for (const chunk of raw.split('\n\n')) {
    for (const line of chunk.split('\n')) {
      if (!line.startsWith('data:')) continue
      try { events.push(JSON.parse(line.slice(5))) } catch { /* keep-alive */ }
    }
  }
  return events
}

async function askOneQuestion(port, headers, stub) {
  const res = await new Promise((resolve, reject) => {
    const payload = JSON.stringify({ message: `Reply with exactly: ${MARKER}`, sessionId: SESSION_ID, interactive: false })
    const req = http.request(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      timeout: 240000,
    }, (r) => {
      let raw = ''
      r.on('data', (d) => { raw += d })
      r.on('end', () => resolve({ status: r.statusCode, raw }))
    })
    req.on('timeout', () => req.destroy(new Error('chat timed out after 240 s')))
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
  const events = parseSse(res.raw)
  const error = events.find((e) => e.type === 'error')
  if (error) throw new Error(`chat error event: ${error.message || JSON.stringify(error).slice(0, 300)}`)
  const text = events.filter((e) => e.type === 'text').map((e) => e.text).join('')
  if (!text.includes(MARKER)) throw new Error(`the answer does not contain ${MARKER}: ${JSON.stringify(text.slice(0, 300))}`)
  if (!stub.seen.length) throw new Error('the stub model never received a request')
  const done = events.find((e) => e.type === 'done')
  return { marker: MARKER, answerChars: text.length, modelCalls: stub.seen.length, done: !!done }
}

function checkPersistenceFiles(dataDir) {
  const providersPath = path.join(dataDir, 'providers.json')
  const sessionPath = path.join(dataDir, 'sessions', `${SESSION_ID}.jsonl`)
  if (!fs.existsSync(providersPath)) throw new Error(`missing ${providersPath}`)
  const providers = JSON.parse(fs.readFileSync(providersPath, 'utf8'))
  if (providers.active !== 'local-server') throw new Error(`providers.json active is ${JSON.stringify(providers.active)}, expected local-server`)
  if (!fs.existsSync(sessionPath)) throw new Error(`missing ${sessionPath}`)
  const session = fs.readFileSync(sessionPath, 'utf8')
  if (!session.includes(MARKER)) throw new Error(`session JSONL does not contain ${MARKER}`)
  return {
    providers: { file: path.basename(providersPath), active: providers.active, bytes: fs.statSync(providersPath).size },
    session: { file: path.basename(sessionPath), bytes: fs.statSync(sessionPath).size, lines: session.split('\n').filter(Boolean).length },
  }
}

async function readBackAfterRestart(port, headers) {
  const p = await request('GET', `http://127.0.0.1:${port}/api/providers`, undefined, headers)
  if (p.status !== 200) throw new Error(`GET /api/providers: HTTP ${p.status}`)
  if (p.json.active !== 'local-server') throw new Error(`active provider after restart is ${JSON.stringify(p.json.active)}`)
  const s = await request('GET', `http://127.0.0.1:${port}/api/session?id=${SESSION_ID}`, undefined, headers)
  if (s.status !== 200) throw new Error(`GET /api/session: HTTP ${s.status} ${s.body.slice(0, 200)}`)
  const text = (s.json.messages || []).map((m) => m.content || '').join('\n')
  if (!text.includes(MARKER)) throw new Error(`the conversation after restart does not contain ${MARKER}`)
  return { active: p.json.active, messages: (s.json.messages || []).length }
}

// ── app process helpers ────────────────────────────────────────────────────
function killTree(child) {
  if (!child || child.exitCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 15000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
    try {
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      else child.kill('SIGKILL')
    } catch { clearTimeout(timer); resolve() }
  })
}

function launch(exe, env, logFile, args = []) {
  const out = fs.openSync(logFile, 'a')
  const child = spawn(exe, args, { env, stdio: ['ignore', out, out], windowsHide: true })
  fs.closeSync(out)
  // A missing exe must read as a failed launch, not crash the whole harness.
  child.spawnError = null
  child.once('error', (err) => { child.spawnError = err })
  return child
}

async function waitEngine(port, child, logFile, timeoutMs) {
  const health = await waitFor(
    () => {
      if (child.spawnError) throw new Error(`could not start the app: ${child.spawnError.message}`)
      return get(`http://127.0.0.1:${port}/health`)
    },
    timeoutMs,
    null,
  )
  if (!health || health.status !== 200) {
    throw new Error(`the engine did not answer :${port}/health in ${timeoutMs / 1000} s${child.exitCode !== null ? ` (app exited ${child.exitCode})` : ''}. Log:\n${tail(logFile)}`)
  }
  const body = JSON.parse(health.body)
  if (!body.ok) throw new Error(`engine /health: ${health.body}`)
  return body
}

async function waitQdrant(timeoutMs) {
  const q = await waitFor(() => get('http://127.0.0.1:16333/healthz'), timeoutMs)
  if (!q || q.status !== 200) throw new Error(`Qdrant did not answer :16333/healthz in ${timeoutMs / 1000} s`)
  return { status: q.status }
}

// ── modes ─────────────────────────────────────────────────────────────────
async function engineMode(engineDir) {
  const dataDir = path.join(OUT, 'engine-data')
  fs.rmSync(dataDir, { recursive: true, force: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const port = await freePort()
  const stub = await startStubModel()
  const logFile = path.join(OUT, 'engine.log')
  const env = {
    ...process.env,
    LEXVAULT_DATA_DIR: dataDir,
    LEXVAULT_SIDECAR_PORT: String(port),
    LEXVAULT_LLM_URL: `${stub.url}/v1`,
    LEXVAULT_QDRANT_URL: 'http://127.0.0.1:9',
    OPENLEX_MONITORS: '0',
  }
  let child = launch(process.execPath, env, logFile, [path.join(engineDir, 'src', 'server.js')])
  try {
    await step('4 launch', async () => {
      const h = await waitEngine(port, child, logFile, 60000)
      return { sidecar: h.sidecar, port, qdrant: 'not needed in engine mode' }
    })
    const headers = await hubHeaders(dataDir)
    await step('5a token', () => ({ hubToken: 'read from run/hub.token' }))
    await step('5b stub answer', async () => {
      await configureStubProvider(port, headers, stub)
      return askOneQuestion(port, headers, stub)
    })
    await step('6 persistence files', async () => checkPersistenceFiles(dataDir))
    await step('7 restart', async () => {
      await killTree(child)
      child = null
      const again = launch(process.execPath, env, logFile, [path.join(engineDir, 'src', 'server.js')])
      child = again
      await waitEngine(port, again, logFile, 60000)
      return readBackAfterRestart(port, headers)
    })
  } finally {
    if (child) await killTree(child)
  }
}

function findInstalledExe() {
  // electron-builder's per-user default is %LOCALAPPDATA%\Programs\<app>; the
  // folder is the package name (lexvault-app), not the product name.
  const programs = path.join(process.env.LOCALAPPDATA || '', 'Programs')
  if (fs.existsSync(programs)) {
    for (const name of fs.readdirSync(programs)) {
      const exe = path.join(programs, name, 'OpenLex.exe')
      if (fs.existsSync(exe)) return { dir: path.join(programs, name), exe }
    }
  }
  const bases = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'OpenLex'),
    path.join(process.env.LOCALAPPDATA || '', 'OpenLex'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'OpenLex'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'OpenLex'),
  ].filter((p) => p && fs.existsSync(p))
  for (const base of bases) {
    const exe = path.join(base, 'OpenLex.exe')
    if (fs.existsSync(exe)) return { dir: base, exe }
  }
  return null
}

async function installerMode() {
  const installer = path.resolve(arg('installer'))
  const expected = String(arg('sha256', '')).toLowerCase()
  const version = arg('version', '0.3.4')
  if (!fs.existsSync(installer)) throw new Error(`no installer at ${installer}`)
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('--sha256=<64 hex chars> is required in installer mode')
  if (process.platform !== 'win32') throw new Error('installer mode runs on Windows only (use --engine=<dir> to rehearse)')

  await step('1 installer hash', async () => {
    const got = await sha256(installer)
    if (got !== expected) throw new Error(`sha256 ${got} != pinned ${expected}`)
    return { file: path.basename(installer), bytes: fs.statSync(installer).size, sha256: got }
  })

  const runInstallerOnce = () => {
    // Run it through PowerShell Start-Process, the invocation scripts/install.ps1
    // uses. A direct Node spawn of the NSIS exe exited 0xC0000005 every time;
    // the same exe started by Start-Process installs. /S is NSIS silent mode,
    // /currentuser keeps an elevated runner on the per-user install.
    const script = [
      `$p = Start-Process -FilePath '${installer.replace(/'/g, "''")}' -ArgumentList '/S','/currentuser' -PassThru`,
      '$null = $p.Handle', // keeps the exit code readable (install.ps1, Windows PowerShell 5.1)
      '$p.WaitForExit()',
      'exit $p.ExitCode',
    ].join('; ')
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout: 600000 })
    if (r.error) return { exit: null, error: r.error.message }
    return { exit: r.status, stderr: (r.stderr || '').trim().slice(0, 500) }
  }
  const killInstalledApp = () => new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve()
    spawn('taskkill', ['/im', 'OpenLex.exe', '/T', '/F'], { stdio: 'ignore', windowsHide: true }).once('exit', resolve).once('error', resolve)
  })

  await step('2 install', async () => {
    // windows-latest (Server 2025) crashed the NSIS stub in System.dll
    // (0xC0000005) before writing a file, then installed cleanly on the next
    // attempt; windows-2022 never did. One bounded retry, every attempt kept
    // in the report, so the flake is recorded instead of hidden.
    const attempts = []
    for (let i = 1; i <= 2; i++) {
      const t0 = Date.now()
      const r = runInstallerOnce()
      attempts.push({
        attempt: i,
        exit: r.exit,
        hex: r.exit === null ? null : `0x${(r.exit >>> 0).toString(16)}`,
        seconds: Math.round((Date.now() - t0) / 1000),
        ...(r.error ? { error: r.error } : {}),
      })
      // One-click NSIS may start the app at the end of a silent install, and a
      // crashed attempt can leave a process behind: close it either way.
      await killInstalledApp()
      if (r.exit === 0) return { attempts, retried: attempts.length > 1 }
      if (i < 2) await sleep(5000)
    }
    const listing = []
    const programs = path.join(process.env.LOCALAPPDATA || '', 'Programs')
    try { for (const n of fs.readdirSync(programs)) listing.push(path.join(programs, n)) } catch { /* none */ }
    throw new Error(`silent install failed ${attempts.length} times (${attempts.map((a) => a.hex).join(', ')}); %LOCALAPPDATA%\\Programs: ${listing.length ? listing.join(', ') : '(empty)'}`)
  })

  const installed = await step('3 files', async () => {
    const found = await waitFor(async () => findInstalledExe(), 30000)
    if (!found) throw new Error('OpenLex.exe is not installed under %LOCALAPPDATA%\\Programs')
    const shim = path.join(found.dir, 'openlex.cmd')
    if (!fs.existsSync(shim)) throw new Error(`missing the openlex.cmd shim at ${shim}`)
    const engine = path.join(found.dir, 'resources', 'engine')
    if (!fs.existsSync(path.join(engine, 'src', 'server.js'))) throw new Error(`missing the bundled engine at ${engine}`)
    const pkg = JSON.parse(fs.readFileSync(path.join(engine, 'package.json'), 'utf8'))
    if (pkg.version !== version) throw new Error(`installed engine version ${pkg.version}, expected ${version}`)
    const uninstaller = fs.readdirSync(found.dir).find((f) => /^Uninstall .*\.exe$/i.test(f)) || null
    if (!uninstaller) throw new Error(`no uninstaller in ${found.dir}`)
    return { dir: found.dir, exe: found.exe, shim: true, engineVersion: pkg.version, uninstaller }
  })

  const port = await freePort()
  const dataDir = path.join(OUT, 'app-data')
  fs.rmSync(dataDir, { recursive: true, force: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const stub = await startStubModel()
  const logFile = path.join(OUT, 'app.log')
  const env = {
    ...process.env,
    LEXVAULT_DATA_DIR: dataDir,
    LEXVAULT_SIDECAR_PORT: String(port),
    OPENLEX_MONITORS: '0',
    ELECTRON_ENABLE_LOGGING: '1',
  }
  let child = launch(installed.exe, env, logFile, ['--disable-gpu'])
  try {
    await step('4 launch', async () => {
      const h = await waitEngine(port, child, logFile, 180000)
      const q = await waitQdrant(60000)
      return { sidecar: h.sidecar, enginePort: port, qdrant: `:16333/healthz ${q.status}` }
    })
    const headers = await hubHeaders(dataDir)
    await step('5a token', () => ({ hubToken: 'read from run/hub.token' }))
    await step('5b stub answer', async () => {
      await configureStubProvider(port, headers, stub)
      return askOneQuestion(port, headers, stub)
    })
    await step('6 persistence files', async () => checkPersistenceFiles(dataDir))
    await step('7 restart', async () => {
      await killTree(child)
      child = null
      await waitFor(() => portFree(port), 30000)
      await waitFor(() => portFree(16333), 60000)
      child = launch(installed.exe, env, logFile, ['--disable-gpu'])
      await waitEngine(port, child, logFile, 180000)
      return readBackAfterRestart(port, headers)
    })
    await step('8 quit', async () => {
      await killTree(child)
      child = null
      const gone = await waitFor(() => portFree(port), 30000)
      if (!gone) throw new Error(`the engine port ${port} is still held after the app was killed`)
      return { enginePortFree: true }
    })
  } finally {
    if (child) await killTree(child)
    const userData = path.join(process.env.APPDATA || '', 'OpenLex')
    REPORT.evidence = [
      copyEvidence(path.join(dataDir, 'providers.json'), 'providers.json'),
      copyEvidence(path.join(dataDir, 'sessions', `${SESSION_ID}.jsonl`), `${SESSION_ID}.jsonl`),
      copyEvidence(path.join(userData, 'engine.log'), 'engine.log'),
      copyEvidence(logFile, 'app.log'),
    ].filter(Boolean)
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  try {
    if (has('engine')) await engineMode(path.resolve(arg('engine')))
    else await installerMode()
    REPORT.result = 'PASS'
  } catch (err) {
    REPORT.result = 'FAIL'
    REPORT.error = err.message
  } finally {
    for (const c of cleanups.reverse()) { try { await c() } catch { /* gone */ } }
    REPORT.finishedAt = new Date().toISOString()
    fs.writeFileSync(path.join(OUT, 'windows-installer-smoke.json'), JSON.stringify(REPORT, null, 2))
    console.log(`RESULT ${REPORT.result} (${REPORT.steps.filter((s) => s.status === 'PASS').length}/${REPORT.steps.length} steps passed) -> ${path.join(OUT, 'windows-installer-smoke.json')}`)
  }
  process.exit(REPORT.result === 'PASS' ? 0 : 1)
}

if (require.main === module) main()
module.exports = { parseSse, startStubModel, checkPersistenceFiles }
