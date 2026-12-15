"use strict"
/**
 * Item133: `GET /api/status` is an open read (the desktop chip polls it),
 * but it used to fan out live work for every caller: the keychain helper
 * spawn behind `llmPing`'s key-presence check (`secrets.hasKey`), plus
 * network probes (qdrant, embeddings). An unauthenticated read must do
 * none of that — the item14/decide-config pattern: pane and hub-token
 * requests get the live probes and the real keychain answer; everyone
 * else gets env/cache-only key presence and last-known/cached probe
 * answers, with the response shape unchanged.
 *
 * Real engine subprocess on a throwaway data dir with a Linux
 * `secret-tool` shim first in PATH counting helper invocations. The
 * active provider is a cloud one whose key exists ONLY behind the shim
 * (no env key in the child env), so a real keychain read is observable
 * both as a spawn and as `model.loaded: true`.
 *
 *   node --test test/status_side_effects.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-statusfx-'))
const SHIM_DIR = path.join(DATA, 'shim')
const SPAWN_LOG = path.join(DATA, 'secret-tool.log')
let child = null
let base = ''
let token = ''

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

async function call(p, headers = {}) {
  const res = await fetch(`${base}${p}`, { headers })
  return { status: res.status, json: await res.json().catch(() => null) }
}
const authed = () => ({ Authorization: `Bearer ${token}` })
const pane = () => ({ Origin: base, 'Sec-Fetch-Site': 'same-origin' })
const spawns = () => (fs.existsSync(SPAWN_LOG) ? fs.readFileSync(SPAWN_LOG, 'utf8').trim().split('\n').filter(Boolean).length : 0)
const LINUX = process.platform === 'linux'

test.before(async () => {
  fs.mkdirSync(SHIM_DIR, { recursive: true })
  // The shim always hands back a key: a spawn is both counted and visible
  // as key presence.
  fs.writeFileSync(path.join(SHIM_DIR, 'secret-tool'), [
    '#!/bin/sh',
    `echo x >> ${JSON.stringify(SPAWN_LOG)}`,
    'echo fake-openai-key',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 })
  fs.writeFileSync(path.join(DATA, 'providers.json'), JSON.stringify({
    active: 'openai',
    overrides: { openai: { baseUrl: 'http://127.0.0.1:9/v1', model: 'gpt-test' } },
  }))
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  const env = {
    ...process.env,
    LEXVAULT_DATA_DIR: DATA,
    LEXVAULT_SIDECAR_PORT: String(port),
    OPENLEX_MONITORS: '0',
    PATH: `${SHIM_DIR}${path.delimiter}${process.env.PATH || ''}`,
  }
  delete env.OPENLEX_KEY_OPENAI // the key exists only behind the shimmed keychain
  delete env.OPENLEX_KEY_DECIDE
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
  token = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
  assert.match(token, /^[a-f0-9]{64}$/)
  const pol = await fetch(`${base}/api/policy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authed() },
    body: JSON.stringify({ rule: { mode: 'allow-list', providers: ['openai'] } }),
  })
  assert.strictEqual(pol.status, 200)
})

test.after(() => {
  if (child) child.kill('SIGTERM')
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('unauthenticated status: env/cache-only key answer, no keychain spawn, no probe fan-out', async () => {
  const before = LINUX ? spawns() : 0
  const r = await call('/api/status')
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
  assert.strictEqual(r.json.model.loaded, false, 'no env/cache key reads as not loaded for unauthenticated callers')
  assert.strictEqual(r.json.model.error, 'no API key set')
  assert.strictEqual(typeof r.json.qdrant, 'boolean', 'qdrant field keeps its boolean shape from cached state')
  assert.deepStrictEqual(r.json.embeddingsAttach, { attached: false }, 'no live embeddings probe for unauthenticated callers')
  if (LINUX) assert.strictEqual(spawns(), before, 'unauthenticated GET /api/status must not spawn the keychain helper')
})

test('pane status reports the real key presence (one helper spawn)', { skip: !LINUX && 'the shim exists only on Linux (secret-tool via PATH)' }, async () => {
  const before = LINUX ? spawns() : 0
  const r = await call('/api/status', pane())
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
  assert.strictEqual(r.json.model.loaded, true, 'the shimmed keychain key is real presence for a pane request')
  assert.strictEqual(r.json.model.error, null)
  if (LINUX) assert.strictEqual(spawns(), before + 1, 'the authorised read consults the keychain exactly once')
})

test('hub-token status reports real presence; unauthenticated then answers from cache without spawning', { skip: !LINUX && 'the shim exists only on Linux (secret-tool via PATH)' }, async () => {
  const tok = await call('/api/status', authed())
  assert.strictEqual(tok.status, 200, JSON.stringify(tok.json))
  assert.strictEqual(tok.json.model.loaded, true)
  const before = LINUX ? spawns() : 0
  const r = await call('/api/status')
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
  assert.strictEqual(r.json.model.loaded, true, 'the cached key answers unauthenticated reads')
  assert.deepStrictEqual(r.json.embeddingsAttach, { attached: false }, 'still no live probe for unauthenticated callers')
  if (LINUX) assert.strictEqual(spawns(), before, 'cache hit spawns nothing')
})
