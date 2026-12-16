"use strict"
/**
 * Semantic request validation for POST /api/chat and POST
 * /api/document/analyze (item 143 probe 6 follow-up, item 146).
 *
 * Probe 6 (pod census of the add-in origin/message boundary, pinned
 * ced50d3): a pane request with {"message":123} returned 200 SSE and
 * reached the chat/model path ("local engine unavailable") — the boundary
 * rejected malformed transport (bad JSON) but never validated the semantic
 * shape of `message`. /api/document/analyze was the same: `new Document(...)`
 * coerces any `text` via String(text || ''), so a non-string was silently
 * accepted and dispatched.
 *
 * Expected after the fix: a non-string or empty `message` on /api/chat and a
 * non-string `text` on /api/document/analyze are refused with 400 JSON
 * before the SSE stream opens and before any model dispatch. Valid requests
 * keep the existing behaviour (200 SSE; on this model-less engine the stream
 * carries the "local engine unavailable" error) — those are the positive
 * controls proving the gate distinguishes shape, not reachability.
 *
 * Boots a real engine on a throwaway data dir; pane headers (same-origin
 * Origin + Sec-Fetch-Site) pass the hub-token gate, exactly like the add-in.
 *
 *   node --test test/semantic_request_validation.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-semantic-'))
let child = null
let base = ''

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

async function post(p, body) {
  const res = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: base,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify(body),
  })
  const raw = await res.text()
  let json = null
  try { json = JSON.parse(raw) } catch { /* SSE or plain text */ }
  return { status: res.status, raw, json, contentType: res.headers.get('content-type') || '' }
}

test.before(async () => {
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      OPENLEX_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_LLM_URL: 'http://127.0.0.1:1',
      LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1',
      LEXVAULT_SIDECAR_CERT: '/nonexistent',
      LEXVAULT_SIDECAR_KEY: '/nonexistent',
      OPENLEX_MONITORS: '0',
      LEXVAULT_KEEPALIVE: '1',
      OPENLEX_TRUSTED_ORIGINS: '',
    },
    stdio: 'ignore',
  })
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
})

test.after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGTERM')
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10000))])
    if (child.exitCode === null) child.kill('SIGKILL')
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
  }
  // Windows keeps the SQLite handles briefly after the process exits: retry.
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

function assertRefusedBeforeDispatch(r, field, label) {
  assert.strictEqual(r.status, 400, `${label}: expected 400, got ${r.status}: ${r.raw.slice(0, 200)}`)
  assert.ok(!r.contentType.includes('text/event-stream'), `${label}: must not open an SSE stream, got ${r.contentType}`)
  assert.ok(r.json && typeof r.json.error === 'string', `${label}: expected JSON error body, got ${r.raw.slice(0, 200)}`)
  assert.match(r.json.error, new RegExp(field), `${label}: error must name the ${field} field, got "${r.json.error}"`)
  assert.ok(!r.raw.includes('local engine unavailable'), `${label}: request reached model dispatch (engine probe ran)`)
}

for (const [label, body] of [
  ['numeric message (probe 6)', { message: 123 }],
  ['null message', { message: null }],
  ['boolean message', { message: true }],
  ['object message', { message: { text: 'hi' } }],
  ['array message', { message: ['hi'] }],
  ['empty message', { message: '' }],
  ['whitespace-only message', { message: '   ' }],
  ['missing message', {}],
  ['null body', null],
]) {
  test(`POST /api/chat refuses ${label} with 400 before model dispatch`, async () => {
    assertRefusedBeforeDispatch(await post('/api/chat', body), 'message', label)
  })
}

for (const [label, body] of [
  ['numeric text', { text: 123 }],
  ['null text', { text: null }],
  ['boolean text', { text: false }],
  ['object text', { text: { body: 'x' } }],
  ['array text', { text: ['x'] }],
  ['missing text', {}],
  ['null body', null],
]) {
  test(`POST /api/document/analyze refuses ${label} with 400 before model dispatch`, async () => {
    assertRefusedBeforeDispatch(await post('/api/document/analyze', body), 'text', label)
  })
}

test('positive control: a valid string message on /api/chat still dispatches (200 SSE)', async () => {
  const r = await post('/api/chat', { message: 'Is this clause enforceable?' })
  assert.strictEqual(r.status, 200, `expected 200, got ${r.status}: ${r.raw.slice(0, 200)}`)
  assert.ok(r.contentType.includes('text/event-stream'), `expected SSE, got ${r.contentType}`)
  assert.ok(r.raw.includes('local engine unavailable'), 'valid request must reach the engine probe (no model in this env)')
})

test('positive control: a valid string text on /api/document/analyze still dispatches (200 SSE)', async () => {
  const r = await post('/api/document/analyze', { text: '1. Liability cap. The seller warrants the shares.' })
  assert.strictEqual(r.status, 200, `expected 200, got ${r.status}: ${r.raw.slice(0, 200)}`)
  assert.ok(r.contentType.includes('text/event-stream'), `expected SSE, got ${r.contentType}`)
  assert.ok(r.raw.includes('local engine unavailable'), 'valid request must reach the engine probe (no model in this env)')
})
