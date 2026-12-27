"use strict"
/**
 * A client that aborts a download must not leave the asset's file descriptor
 * open in the engine. The static add-in route used a bare `pipe(res)`, which
 * does not destroy the read stream when the socket dies: one fd leaked per
 * aborted download and the stream's unhandled 'error' killed the process at
 * the fd limit.
 *
 * Boots the real engine on a temp add-in root, aborts downloads mid-stream and
 * counts the open fds pointing at the asset (/proc, Linux only).
 *
 *   node --test test/static_abort.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const net = require('net')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const SERVER = path.join(__dirname, '..', 'src', 'server.js')
const FILE_MB = 8
const TRIALS = 40
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })
}

function health(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: timeoutMs }, (res) => {
      res.resume()
      resolve(res.statusCode >= 200 && res.statusCode < 300)
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
  })
}

async function waitHealth(port, ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await health(port)) return true
    await sleep(50)
  }
  return false
}

// Request `p`; abort on the first data chunk (or after the whole body when abort=false).
function fetchOnce(port, p, abort) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: p, agent: false }, (res) => {
      let bytes = 0
      res.on('data', (c) => {
        bytes += c.length
        if (abort) {
          req.destroy()
          resolve({ status: res.statusCode, bytes, aborted: true })
        }
      })
      res.on("end", () => resolve({ status: res.statusCode, bytes, aborted: false }))
      res.on("error", () => resolve({ status: res.statusCode, bytes, aborted: abort }))
    })
    req.on("error", () => resolve({ status: null, bytes: 0, aborted: abort }))
  })
}

// Open fds of `pid` that point at `asset` (Linux /proc).
function fdsOnAsset(pid, asset) {
  const dir = `/proc/${pid}/fd`
  let n = 0
  for (const name of fs.readdirSync(dir)) {
    try {
      const target = fs.readlinkSync(path.join(dir, name))
      if (target === asset || target.startsWith(`${asset} (deleted)`)) n++
    } catch { /* closed between readdir and readlink */ }
  }
  return n
}

test('an aborted static download releases its fd', { skip: process.platform !== 'linux' ? 'fd counting reads /proc (Linux only)' : false }, async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-abortfd-'))
  const addin = path.join(data, 'addin')
  fs.mkdirSync(path.join(addin, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(addin, 'taskpane.html'), '<!doctype html><title>t</title>\n')
  const asset = path.join(addin, 'assets', 'big.bin')
  fs.closeSync(fs.openSync(asset, 'w'))
  fs.truncateSync(asset, FILE_MB * 1024 * 1024)

  const port = await freePort()
  let log = ''
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: data,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_SIDECAR_CERT: '/nonexistent',
      LEXVAULT_SIDECAR_KEY: '/nonexistent',
      LEXVAULT_ADDIN_ROOT: addin,
      LEXVAULT_LLM_URL: 'http://127.0.0.1:1',
      LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1',
      OPENLEX_MONITORS: '0',
      LEXVAULT_KEEPALIVE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (c) => { log += c })
  child.stderr.on('data', (c) => { log += c })
  t.after(() => {
    child.kill('SIGKILL')
    fs.rmSync(data, { recursive: true, force: true })
  })

  assert.ok(await waitHealth(port, 30000), `engine never listened:\n${log.slice(-2000)}`)

  // A full download still delivers the whole asset.
  const size = fs.statSync(asset).size
  const full = await fetchOnce(port, '/assets/big.bin', false)
  assert.strictEqual(full.bytes, size, 'a full download returns every byte')

  // Let the full download's read stream close before taking the baseline,
  // so it is not mistaken for a leak from the aborted trials (Node 20 can
  // release the fd slightly later than Node 22).
  const baselineDeadline = Date.now() + 2000
  while (Date.now() < baselineDeadline && fdsOnAsset(child.pid, asset) !== 0) await sleep(50)

  // Abort downloads mid-stream: every read stream must be destroyed.
  const before = fdsOnAsset(child.pid, asset)
  for (let i = 0; i < TRIALS; i++) await fetchOnce(port, '/assets/big.bin', true)
  await sleep(1000)
  const after = fdsOnAsset(child.pid, asset)
  assert.strictEqual(after - before, 0, `${TRIALS} aborted downloads kept ${after - before} fds open`)

  assert.strictEqual(child.exitCode, null, 'the engine is still running')
  assert.ok(await health(port, 1000), '/health answers after the aborts')
  assert.doesNotMatch(log, /Unhandled 'error' event/)
})
