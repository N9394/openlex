"use strict"
/**
 * Unauthenticated GETs must not cause side effects beyond reading:
 *
 * - `GET /api/matters/recall?summary=1` runs the model (`llm.chat`, up to
 *   500 tokens, recall notes may leave the machine for hosted providers),
 *   so like every POST (and the `/api/hub/*` GETs) it needs a pane request
 *   or the hub token. Plain recall without a summary stays open, and the
 *   CLI (`bin/client.js request()` sends the hub token when readable) and
 *   the panes keep working.
 * - `GET /api/decide/config` answered `hasKey` by spawning the OS keychain
 *   helper (`secrets.hasKey` → `security`/`secret-tool`/PowerShell). An
 *   unauthenticated read must not spawn subprocesses: it answers from the
 *   env override / in-memory cache only. Pane and hub-token requests may
 *   still consult the keychain.
 *
 * Real engine subprocess on a throwaway data dir, a fake model that counts
 * calls, and (Linux) a `secret-tool` shim first in PATH that counts helper
 * invocations. On macOS/Windows the helper is invoked by absolute path, so
 * the spawn-count assertions are Linux-only; the response-shape and
 * no-model-call assertions run everywhere.
 *
 *   node --test test/get_side_effects.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-getfx-'))
const SHIM_DIR = path.join(DATA, 'shim')
const SPAWN_LOG = path.join(DATA, 'secret-tool.log')
const SPAWN_MODE = path.join(DATA, 'secret-tool.mode')
let child = null
let base = ''
let token = ''
let matterId = ''
let modelCalls = 0

// Fake model: counts every call, answers the recall-summary prompt.
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    modelCalls++
    let prompt = ''
    try { prompt = JSON.parse(raw).messages.map((m) => m.content).join('\n') } catch { /* counting is the point */ }
    const reply = prompt.includes('recall what is already known')
      ? 'The client wants a liability cap of EUR 1m [1].'
      : '[]'
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
  })
})

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

async function call(method, p, { body = null, headers = {} } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}
const authed = () => ({ Authorization: `Bearer ${token}` })
const pane = () => ({ Origin: base, 'Sec-Fetch-Site': 'same-origin' })
const spawns = () => (fs.existsSync(SPAWN_LOG) ? fs.readFileSync(SPAWN_LOG, 'utf8').trim().split('\n').filter(Boolean).length : 0)
const LINUX = process.platform === 'linux'

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  // secret-tool shim (Linux helper spawns go through PATH): log every
  // invocation; succeed with a key only when the mode file says "key".
  fs.mkdirSync(SHIM_DIR, { recursive: true })
  fs.writeFileSync(SPAWN_MODE, 'fail')
  fs.writeFileSync(path.join(SHIM_DIR, 'secret-tool'), [
    '#!/bin/sh',
    `echo x >> ${JSON.stringify(SPAWN_LOG)}`,
    `if [ "$(cat ${JSON.stringify(SPAWN_MODE)} 2>/dev/null)" = "key" ]; then echo fake-decide-key; exit 0; fi`,
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 })
  // Fake provider as the active model, decided before the engine boots.
  fs.writeFileSync(path.join(DATA, 'providers.json'), JSON.stringify({
    active: 'openai',
    overrides: { openai: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-test' } },
  }))
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  const env = {
    ...process.env,
    LEXVAULT_DATA_DIR: DATA,
    LEXVAULT_SIDECAR_PORT: String(port),
    OPENLEX_MONITORS: '0',
    OPENLEX_KEY_OPENAI: 'sk-test',
    PATH: `${SHIM_DIR}${path.delimiter}${process.env.PATH || ''}`,
  }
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
  // Data policy: the fake provider is allowed to receive matter data.
  const pol = await call('POST', '/api/policy', { body: { rule: { mode: 'allow-list', providers: ['openai'] } }, headers: authed() })
  assert.strictEqual(pol.status, 200, JSON.stringify(pol.json))
  // A matter with one stored note the recall can hit.
  const created = await call('POST', '/api/matters', { body: { title: 'Acme supply', number: '2026-040', client: 'Acme' }, headers: authed() })
  assert.strictEqual(created.status, 200, JSON.stringify(created.json))
  const matter = created.json.matter || created.json
  matterId = matter.id
  assert.ok(matterId)
  const wsRes = await call('GET', '/api/workspace', { headers: authed() })
  assert.strictEqual(wsRes.status, 200)
  // workspace.matterFolder(matterLabel(matter)): "<number> <title>", non-word → "_"
  const label = `${matter.number} ${matter.title}`.replace(/[^\w\-.]/g, '_').slice(0, 80)
  const folder = path.join(wsRes.json.base, label)
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, 'notes.md'), '- Liability cap: EUR 1m. An uncapped liability is the risk.\n')
})

test.after(() => {
  if (child) child.kill('SIGTERM')
  fake.close()
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('plain recall (no summary) requires the hub token (GET /api gated) and makes no model call', async () => {
  const before = modelCalls
  const denied = await call('GET', `/api/matters/recall?id=${matterId}&q=${encodeURIComponent('liability cap')}`)
  assert.strictEqual(denied.status, 401, JSON.stringify(denied.json))
  assert.match(denied.json.error, /hub token required/)
  assert.strictEqual(modelCalls, before, 'unauthenticated GET must not cause model compute')
  const r = await call('GET', `/api/matters/recall?id=${matterId}&q=${encodeURIComponent('liability cap')}`, { headers: authed() })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
  assert.ok(r.json.hits.length >= 1, 'the stored note is found')
  assert.strictEqual(r.json.summary, undefined)
  assert.strictEqual(modelCalls, before, 'no model call without summary=1')
})

test('unauthenticated recall?summary=1 is refused and never reaches the model', async () => {
  const before = modelCalls
  const r = await call('GET', `/api/matters/recall?id=${matterId}&q=${encodeURIComponent('liability cap')}&summary=1`)
  assert.strictEqual(r.status, 401, JSON.stringify(r.json))
  assert.match(r.json.error, /hub token required/)
  assert.strictEqual(modelCalls, before, 'unauthenticated GET must not cause model compute')
})

test('a wrong hub token is refused for recall?summary=1, no model call', async () => {
  const before = modelCalls
  const r = await call('GET', `/api/matters/recall?id=${matterId}&q=${encodeURIComponent('liability cap')}&summary=1`, { headers: { Authorization: `Bearer ${'0'.repeat(64)}` } })
  assert.strictEqual(r.status, 401)
  assert.strictEqual(modelCalls, before)
})

test('hub-token recall?summary=1 still summarises (the CLI shape)', async () => {
  const before = modelCalls
  const r = await call('GET', `/api/matters/recall?id=${matterId}&q=${encodeURIComponent('liability cap')}&summary=1`, { headers: authed() })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
  assert.strictEqual(r.json.summary, 'The client wants a liability cap of EUR 1m [1].')
  assert.strictEqual(modelCalls, before + 1, 'exactly one model call for the authorised summary')
})

test('pane recall?summary=1 still summarises, no token needed', async () => {
  const before = modelCalls
  const r = await call('GET', `/api/matters/recall?id=${matterId}&q=${encodeURIComponent('liability cap')}&summary=1`, { headers: pane() })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
  assert.strictEqual(modelCalls, before + 1)
})

test('unauthenticated decide/config is refused — no keychain spawn', async () => {
  const before = LINUX ? spawns() : 0
  const r = await call('GET', '/api/decide/config')
  assert.strictEqual(r.status, 401, JSON.stringify(r.json))
  assert.match(r.json.error, /hub token required/)
  if (LINUX) assert.strictEqual(spawns(), before, 'unauthenticated GET must not spawn the keychain helper')
})

test('hub-token decide/config may consult the keychain', async () => {
  const before = LINUX ? spawns() : 0
  const r = await call('GET', '/api/decide/config', { headers: authed() })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
  assert.strictEqual(typeof r.json.hasKey, 'boolean')
  if (LINUX) assert.strictEqual(spawns(), before + 1, 'the authorised read spawns the helper once (failing shim = no key)')
})

test('once read, authed decide/config uses the cache without spawning; unauthenticated is still refused', { skip: !LINUX && 'spawn counting needs the PATH-resolved Linux helper' }, async () => {
  fs.writeFileSync(SPAWN_MODE, 'key')
  const before = spawns()
  const ok = await call('GET', '/api/decide/config', { headers: authed() })
  assert.strictEqual(ok.json.hasKey, true, 'shim returned a key')
  assert.strictEqual(spawns(), before + 1)
  const cached = spawns()
  const r = await call('GET', '/api/decide/config', { headers: authed() })
  assert.strictEqual(r.status, 200)
  assert.strictEqual(r.json.hasKey, true, 'cache presence answers authed reads')
  assert.strictEqual(spawns(), cached, 'cache hit spawns nothing')
  const denied = await call('GET', '/api/decide/config')
  assert.strictEqual(denied.status, 401)
  assert.strictEqual(spawns(), cached, 'refused GET must not spawn the keychain helper')
})
