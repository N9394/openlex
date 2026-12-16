"use strict"
/**
 * Item133 local-provider arms of the /api/status self-gate:
 *
 * - `local-server` (Ollama/llama.cpp on loopback) is `local: true` but
 *   `kind: 'openai'` with no key: its unauthenticated status answer is
 *   the policy-only ping result. It must NOT be overridden by the bundled
 *   llama's cached state (`llamaState`), which is only the kind-`local`
 *   provider's last-known answer.
 * - the bundled local provider (`kind: 'local'`): unauthenticated reads
 *   answer `loaded` from last-known state without probing the model
 *   server; a pane request still runs the live probe.
 *
 * Real engine subprocesses on throwaway data dirs (the
 * get_side_effects/status_side_effects pattern, minus the keychain shim:
 * neither provider here ever consults a key).
 *
 *   node --test test/status_local_side_effects.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

async function startEngine(providersJson, allowProvider) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-statusloc-'))
  if (providersJson) fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify(providersJson))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  // Pin the local-model URL to a dead port so the bundled-local arm never
  // attaches to a real Ollama/App proxy on the host machine.
  const deadLlmPort = await freePort()
  const env = {
    ...process.env,
    LEXVAULT_DATA_DIR: data,
    LEXVAULT_SIDECAR_PORT: String(port),
    LEXVAULT_LLM_URL: `http://127.0.0.1:${deadLlmPort}`,
    LEXVAULT_LLM_URL_STRICT: '1',
    OPENLEX_MONITORS: '0',
  }
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const stop = () => { child.kill('SIGTERM'); fs.rmSync(data, { recursive: true, force: true }) }
  let token = ''
  try {
    const deadline = Date.now() + 30000
    for (;;) {
      try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error('engine did not come up')
      await new Promise((r) => setTimeout(r, 200))
    }
    token = fs.readFileSync(path.join(data, 'run', 'hub.token'), 'utf8').trim()
    const pol = await fetch(`${base}/api/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ rule: { mode: 'allow-list', providers: [allowProvider] } }),
    })
    assert.strictEqual(pol.status, 200)
  } catch (err) {
    stop()
    throw err
  }
  const call = async (p, headers = {}) => {
    const res = await fetch(`${base}${p}`, { headers })
    return { status: res.status, json: await res.json().catch(() => null) }
  }
  return { call, stop, authed: { Authorization: `Bearer ${token}` }, pane: { Origin: base, 'Sec-Fetch-Site': 'same-origin' } }
}

test('local-server: unauthenticated loaded is the policy-only answer, never bundled-llama state', async () => {
  const e = await startEngine({ active: 'local-server' }, 'local-server')
  try {
    const r = await e.call('/api/status')
    assert.strictEqual(r.status, 200, JSON.stringify(r.json))
    assert.strictEqual(r.json.model.provider, 'local-server')
    assert.strictEqual(r.json.model.loaded, true, 'allowed + no key needed: loaded without touching llamaState')
    assert.strictEqual(r.json.model.error, null)
    assert.strictEqual(typeof r.json.qdrant, 'boolean')
    assert.deepStrictEqual(r.json.embeddingsAttach, { attached: false })
  } finally { e.stop() }
})

test('bundled local provider: unauthenticated loaded comes from last-known state, pane probes live', async () => {
  const e = await startEngine(null, 'local')
  try {
    const unauth = await e.call('/api/status')
    assert.strictEqual(unauth.status, 200, JSON.stringify(unauth.json))
    assert.strictEqual(unauth.json.model.loaded, false, 'no llama was started in this data dir: last-known state is not loaded')
    assert.strictEqual(unauth.json.model.error, null)
    assert.ok(typeof unauth.json.model.name === 'string' && unauth.json.model.name.length > 0, 'model name falls back to the configured default')
    assert.deepStrictEqual(unauth.json.embeddingsAttach, { attached: false })

    const pane = await e.call('/api/status', e.pane)
    assert.strictEqual(pane.status, 200, JSON.stringify(pane.json))
    assert.strictEqual(pane.json.model.loaded, false, 'the live probe also finds no model server here')
    assert.ok(typeof pane.json.model.error === 'string' && pane.json.model.error.length > 0, 'the live probe surfaces its error, unlike the unauthenticated synthetic answer')
  } finally { e.stop() }
})
