"use strict"
/**
 * Self-update handover regression (gate H1/H3/H4): the successor sidecar
 * (LEXVAULT_UPDATED=1) is started while the old one still holds the port;
 * it must retry and bind after the old process exits, not die EADDRINUSE.
 *
 *   node --test test/update_handover.test.js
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
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-handover-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}

function start(port, successor) {
  return spawn(process.execPath, [SERVER], {
    stdio: 'ignore',
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_LLM_URL: 'http://127.0.0.1:1',
      LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1',
      LEXVAULT_SIDECAR_CERT: '/nonexistent',
      LEXVAULT_SIDECAR_KEY: '/nonexistent',
      OPENLEX_MONITORS: '0',
      LEXVAULT_KEEPALIVE: '1',
      ...(successor ? { LEXVAULT_UPDATED: '1' } : {}),
    },
  })
}

function health(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: timeoutMs }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300) })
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

test('the restarted sidecar retries and binds after the old one exits', { timeout: 120000 }, async () => {
  for (let trial = 0; trial < 3; trial++) {
    const port = await freePort()
    const a = start(port, false)
    const b = start(port, true)
    try {
      assert.ok(await waitHealth(port, 15000), `trial ${trial}: the first sidecar never bound`)
      await sleep(1500) // the old restart() grace, the worst case for the child
      assert.strictEqual(b.exitCode, null, `trial ${trial}: the successor exited EADDRINUSE before the handover`)
      a.kill('SIGKILL')
      assert.ok(await waitHealth(port, 5000), `trial ${trial}: the successor never bound after the old process exited`)
    } finally {
      a.kill('SIGKILL')
      b.kill('SIGKILL')
    }
  }
})
