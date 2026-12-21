"use strict"
/**
 * Lotus 2 first-answer regressions (owner-found: fresh Windows user, Lotus 2,
 * no response at all). Linux-only proof by simulation: a fake llama-server and
 * a fake LLM HTTP surface exercise the spawn / health / first-token / happy
 * paths without Windows, a GPU or the real 2.7 GB GGUF.
 *
 *   node --test sidecar/test/lotus_first_answer.test.js
 *
 * Each failure test asserts a TYPED error and a bounded wait: a silent hang
 * fails the test by timeout, not by a missing assertion.
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const net = require('node:net')
const http = require('node:http')
const path = require('node:path')

// The fake llama-server executables below are POSIX shell scripts, so the two
// tests that need them to actually run are Linux/macOS only (the file header's
// Linux-only proof). Windows still runs the rest: spawn failure, missing model,
// missing binary, and the fake LLM surface.
const posixOnly = process.platform === 'win32' ? { skip: 'POSIX shell fake binary: Linux-only proof by simulation' } : {}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'lotus-first-answer-'))
process.env.HOME = TMP
process.env.LEXVAULT_DATA_DIR = path.join(TMP, 'data')
process.env.LEXVAULT_LLM_MODEL = 'lotus-2'
process.env.LEXVAULT_LLM_URL_STRICT = '1'
process.env.OPENLEX_LLAMA_READY_TIMEOUT_MS = '800'
process.env.OPENLEX_LLAMA_READY_POLL_MS = '50'
process.env.OPENLEX_FIRST_TOKEN_TIMEOUT_MS = '300'
process.env.OPENLEX_STREAM_IDLE_TIMEOUT_MS = '300'
process.env.OPENLEX_DOWNLOAD_TIMEOUT_MS = '300'

// Bound every failure test from the outside too: if a fix is reverted and the
// promise never settles, the test FAILS in 5s instead of hanging the suite.
function within(ms, promise, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: no answer within ${ms}ms (silent hang)`) ), ms)),
  ])
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer()
  s.on('error', reject)
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
})

const MODEL_DIR = path.join(process.env.LEXVAULT_DATA_DIR, 'models')
fs.mkdirSync(MODEL_DIR, { recursive: true })
const MODEL = path.join(MODEL_DIR, 'lotus-2.gguf')
fs.writeFileSync(MODEL, 'GGUF-fake')

let runtime, local, downloads, LLM_PORT

test.before(async () => {
  LLM_PORT = await freePort()
  process.env.LEXVAULT_LLM_URL = `http://127.0.0.1:${LLM_PORT}`
  runtime = require('../src/runtime')
  local = require('../src/providers/local')
  downloads = require('../src/downloads')
})

test.after(() => {
  try { runtime.stop() } catch { /* nothing spawned */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

test('missing model: typed MODEL_MISSING, not a spawn wait', async () => {
  fs.renameSync(MODEL, MODEL + '.off')
  try {
    const s = await runtime.ensureLlama()
    assert.strictEqual(s.ok, false)
    assert.strictEqual(s.code, 'MODEL_MISSING')
    assert.strictEqual(s.retryable, false)
    assert.match(s.reason, /model not installed/)
  } finally {
    fs.renameSync(MODEL + '.off', MODEL)
  }
})

test('missing llama-server binary: typed BINARY_MISSING', async () => {
  const savedPath = process.env.PATH
  process.env.PATH = ''
  delete process.env.OPENLEX_LLAMA_SERVER
  try {
    const s = await runtime.ensureLlama()
    assert.strictEqual(s.ok, false)
    assert.strictEqual(s.code, 'BINARY_MISSING')
    assert.strictEqual(s.retryable, false)
  } finally {
    process.env.PATH = savedPath
  }
})

test('spawn failure (not executable): typed SPAWN_FAILED, bounded wait', posixOnly, async () => {
  const bin = path.join(TMP, 'llama-server-noexec')
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
  process.env.OPENLEX_LLAMA_SERVER = bin
  try {
    const started = Date.now()
    const s = await within(5000, runtime.ensureLlama(), 'spawn failure')
    const elapsed = Date.now() - started
    assert.strictEqual(s.ok, false)
    assert.strictEqual(s.code, 'SPAWN_FAILED')
    assert.strictEqual(s.retryable, true)
    assert.match(s.reason, /could not start/i)
    assert.ok(elapsed < 5000, `spawn failure took ${elapsed}ms; it must not wait out the readiness timeout`)
  } finally {
    delete process.env.OPENLEX_LLAMA_SERVER
    runtime.stop()
  }
})

test('llama-server exits immediately: typed EXITED_EARLY with the exit code', posixOnly, async () => {
  const bin = path.join(TMP, 'llama-server-exit')
  fs.writeFileSync(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "version: 0.1.0-dev (build 10400)"; exit 0; fi\nexit 7\n', { mode: 0o755 })
  process.env.OPENLEX_LLAMA_SERVER = bin
  try {
    const s = await within(5000, runtime.ensureLlama(), 'exited early')
    assert.strictEqual(s.ok, false)
    assert.strictEqual(s.code, 'EXITED_EARLY')
    assert.match(s.reason, /exit 7/)
  } finally {
    delete process.env.OPENLEX_LLAMA_SERVER
    runtime.stop()
  }
})

test('health-check timeout: typed HEALTH_TIMEOUT after the bounded deadline', posixOnly, async () => {
  const bin = path.join(TMP, 'llama-server-hang')
  fs.writeFileSync(bin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "version: 0.1.0-dev (build 10400)"; exit 0; fi\nexec sleep 30\n', { mode: 0o755 })
  process.env.OPENLEX_LLAMA_SERVER = bin
  try {
    const started = Date.now()
    const s = await within(5000, runtime.ensureLlama(), 'health timeout')
    const elapsed = Date.now() - started
    assert.strictEqual(s.ok, false)
    assert.strictEqual(s.code, 'HEALTH_TIMEOUT')
    assert.strictEqual(s.retryable, true)
    assert.match(s.reason, /did not answer within/)
    assert.ok(elapsed < 10000, `health timeout took ${elapsed}ms; it must honour the deadline`)
  } finally {
    delete process.env.OPENLEX_LLAMA_SERVER
    runtime.stop()
  }
})

// One fake LLM surface for the first-token and happy paths: it answers the
// surface-detection ping and /api/tags, streams a token for a normal question,
// and accepts-but-never-answers a question containing HANG.
test('streaming chat against a fake LLM surface', async (t) => {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ models: [{ name: 'lotus-2' }] }))
        return
      }
      let parsed = {}
      try { parsed = JSON.parse(body) } catch { /* not JSON */ }
      const text = (parsed.messages || []).map((m) => m.content).join(' ')
      if (parsed.max_tokens === 1) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
        return
      }
      if (text.includes('HANG')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        return // headers only, then silence: the first-token timeout must fire
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'PONG' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  const sockets = new Set()
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise((resolve) => server.listen(LLM_PORT, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve) }))

  await t.test('first-token timeout: typed FIRST_TOKEN_TIMEOUT, bounded wait', async () => {
    const started = Date.now()
    await assert.rejects(
      within(5000, local.chatWithReasoning([{ role: 'user', content: 'HANG please' }]), 'first token'),
      (err) => {
        assert.strictEqual(err.code, 'FIRST_TOKEN_TIMEOUT', `code was ${err.code}: ${err.message}`)
        assert.match(err.message, /did not start answering/)
        return true
      },
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed < 5000, `first-token timeout took ${elapsed}ms`)
  })

  await t.test('happy path: the first answer arrives', async () => {
    const res = await local.chatWithReasoning([{ role: 'user', content: 'hello' }])
    assert.strictEqual(res.content, 'PONG')
  })
})

test('download inactivity timeout: a stalled transfer rejects', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': '999999' })
    // headers only, then silence
  })
  const sockets = new Set()
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve) }))
  const { port } = server.address()
  await assert.rejects(
    within(5000, downloads.httpGet(`http://127.0.0.1:${port}/model.gguf`, {}), 'download'),
    (err) => {
      assert.match(err.message, /download timeout/)
      return true
    },
  )
})
