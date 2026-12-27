/**
 * Engine boot recovery (desktop App): a busy default port must not leave the
 * App with a dead engine ("OpenLex is not running in the background").
 *
 *   node --test desktop/electron/test/engine-boot.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const http = require('http')
const { spawn } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..', '..')
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-engine-boot-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.LEXVAULT_SIDECAR_CERT = '/nonexistent'
process.env.LEXVAULT_SIDECAR_KEY = '/nonexistent'
process.env.OPENLEX_MONITORS = '0'

const { ensureEngine, stopEngine } = require('../main/engine')
const { readSidecar, HubClient } = require('../main/hub-client')

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 10000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await fn()
    if (v) return v
    await wait(100)
  }
  throw new Error('timeout')
}
const sleep = wait

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })
}

function listen(srv, port) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(port, '127.0.0.1', resolve)
  })
}

function httpJson(port, pathname) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 1000 }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (body += c))
      res.on('end', () => {
        try { resolve(JSON.parse(body)) } catch { resolve(null) }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
  })
}

async function cleanRegistry() {
  await until(() => !fs.existsSync(path.join(DATA, 'run', 'sidecar.json')), 5000).catch(() => {})
}

const optsFor = (port, logName) => ({
  engineDir: path.join(ROOT, 'sidecar', 'src'),
  logPath: path.join(DATA, logName),
  llmProxy: 'http://127.0.0.1:1',
  qdrantUrl: 'http://127.0.0.1:1',
  port,
})

test('engine failure reason is carried to hub calls (not just "not running")', async () => {
  const hub = new HubClient({ version: 't', backend: 'x', engineError: 'port 18001 held by another program' })
  await assert.rejects(() => hub.request('GET', '/api/status'), /OpenLex engine did not start: port 18001 held/)
  await assert.rejects(() => hub.stream('/api/chat', {}, () => {}), /OpenLex engine did not start: port 18001 held/)
})

test('port held by another program: starts the engine on the next free port and registers it', async () => {
  const base = await freePort()
  const dummy = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, other: true }))
  })
  await listen(dummy, base)
  try {
    const res = await ensureEngine(optsFor(base, 'engine-other.log'))
    assert.strictEqual(res.error, undefined, res.error)
    assert.ok(res.url, 'engine started')
    assert.notStrictEqual(res.url, `http://127.0.0.1:${base}`, 'does not fight the other program for the default port')
    const reg = readSidecar()
    assert.ok(reg && reg.url === res.url, 'sidecar.json points at the alternate port')
    const status = await new HubClient({ version: 't' }).request('GET', '/api/status')
    assert.ok(status.model, 'engine answers on the alternate port')
  } finally {
    stopEngine()
    await cleanRegistry()
    await new Promise((r) => dummy.close(r))
  }
})

test('stale unregistered OpenLex engine on the port is replaced in place', async () => {
  const base = await freePort()
  const otherData = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-stale-engine-'))
  const stale = spawn(process.execPath, [path.join(ROOT, 'sidecar', 'src', 'server.js')], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: otherData,
      LEXVAULT_SIDECAR_PORT: String(base),
      LEXVAULT_SIDECAR_CERT: '/nonexistent',
      LEXVAULT_SIDECAR_KEY: '/nonexistent',
      LEXVAULT_LLM_URL: 'http://127.0.0.1:1',
      LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1',
      LEXVAULT_KEEPALIVE: '1',
      OPENLEX_MONITORS: '0',
    },
    stdio: 'ignore',
  })
  try {
    const health = await until(async () => {
      const h = await httpJson(base, '/health')
      return h?.ok && h?.sidecar ? h : null
    }, 12000)
    assert.ok(health.sidecar, 'stale engine is listening')
    // It uses a different data dir → different hub token → unadoptable, like
    // a leftover sidecar from an older install or another worktree.
    assert.ok(!readSidecar(), 'no registry entry in this app\'s data dir')

    const res = await ensureEngine(optsFor(base, 'engine-stale.log'))
    assert.strictEqual(res.error, undefined, res.error)
    assert.strictEqual(res.url, `http://127.0.0.1:${base}`, 'reclaims the normal port after stopping the stale engine')
    await until(() => stale.exitCode !== null || stale.signalCode !== null, 5000)
    const reg = readSidecar()
    assert.ok(reg && reg.pid !== stale.pid, 'new engine registered')
    const status = await new HubClient({ version: 't' }).request('GET', '/api/status')
    assert.ok(status.model, 'new engine answers on the same port')
  } finally {
    try { stale.kill('SIGKILL') } catch { /* gone */ }
    stopEngine()
    await cleanRegistry()
    fs.rmSync(otherData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test.after(async () => {
  stopEngine()
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})
