"use strict"
/**
 * F-04/F-05/F-23: ONE model-health object. The chip, chat errors, the
 * model dialog and Diagnose must all tell the same story: which model
 * is selected, its size, who owns the service on port 11434 (OpenLex's
 * own supervisor proxy is NOT Ollama), whether it answers, and why not.
 *
 *   node --test test/model_health.test.js
 *
 * Offline: stub servers on ephemeral loopback ports (a supervisor-like
 * /healthz+/api/tags service and a real-Ollama-like /api/version one),
 * a temp data dir. No downloads, no model runs.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-health-'))
process.env.LEXVAULT_DATA_DIR = DATA
delete process.env.LEXVAULT_LLM_MODEL
delete process.env.OPENLEX_LLM_MODEL

const lm = require('../src/local_models')

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler)
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
  })
}
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }

// Supervisor-like: OpenLex's own proxy. /healthz answers locally with
// {ok,llmRunning}; /api/tags lists ONE real model (after the F-04 fix).
const supervisorLike = async (req, res) => {
  if (req.url === '/healthz') return json(res, 200, { ok: true, llmRunning: true })
  if (req.url === '/api/tags') return json(res, 200, { models: [{ name: 'lotus-2-reasoning-q4_k_m', model: 'lotus-2-reasoning-q4_k_m', size: 5.2 * 1024 ** 3 }] })
  return json(res, 404, { error: 'not found' })
}
// Real-Ollama-like, including the size-0 'local' placeholder pair the old
// supervisor shim used to emit (must never become two selectable rows).
const ollamaLike = async (req, res) => {
  if (req.url === '/api/version') return json(res, 200, { version: '0.12.0' })
  if (req.url === '/api/tags') return json(res, 200, {
    models: [
      { name: 'local', model: 'local', size: 0 },
      { name: 'local', model: 'local', size: 0 },
      { name: 'qwen3.5:9b', size: 5.4 * 1024 ** 3 },
    ],
  })
  return json(res, 404, { error: 'not found' })
}

const hits = []
async function withStub(handler, fn) {
  const { srv, port } = await listen((req, res) => { hits.push(req.url); handler(req, res) })
  const saved = process.env.OLLAMA_HOST
  process.env.OLLAMA_HOST = `http://127.0.0.1:${port}`
  try { return await fn(port) } finally {
    if (saved === undefined) delete process.env.OLLAMA_HOST
    else process.env.OLLAMA_HOST = saved
    srv.close()
  }
}

test('singleActive: at most one active entry survives (first wins)', () => {
  const list = [{ id: 'a', active: true }, { id: 'b', active: true }, { id: 'c', active: false }]
  const out = lm.singleActive(list)
  assert.equal(out.filter((m) => m.active).length, 1)
  assert.equal(out[0].active, true)
  assert.equal(list[1].active, true, 'input is not mutated')
})

test('filterTagModels: size-0 generic placeholders are dropped, real models kept', () => {
  const models = [
    { name: 'local', model: 'local', size: 0 },
    { name: 'local', model: 'local', size: 0 },
    { name: 'qwen3.5:9b', size: 5.4 * 1024 ** 3 },
    { name: 'lotus-2-reasoning-q4_k_m', size: 5.2 * 1024 ** 3 },
  ]
  const out = lm.filterTagModels(models)
  assert.deepEqual(out.map((m) => m.name), ['qwen3.5:9b', 'lotus-2-reasoning-q4_k_m'])
})

test('buildHealth: ready local model names itself, its size and its owner', () => {
  const h = lm.buildHealth({
    providerId: 'local', local: true, reachable: true,
    selectedName: 'lotus-2-reasoning-q4_k_m',
    installedModels: [{ id: 'gguf:lotus-2-reasoning-q4_k_m.gguf', runtime: 'gguf', name: 'lotus-2-reasoning-q4_k_m', sizeGb: 5.2, active: true }],
    owner11434: 'openlex', llmError: null,
  })
  assert.equal(h.state, 'ready')
  assert.equal(h.reachable, true)
  assert.equal(h.modelId, 'lotus-2-reasoning-q4_k_m')
  assert.equal(h.sizeGb, 5.2)
  assert.equal(h.owner, 'openlex')
  assert.equal(h.reasonCode, 'ok')
})

test('buildHealth: installed but not answering is said plainly, with the model named', () => {
  const h = lm.buildHealth({
    providerId: 'local-server', local: true, reachable: false,
    selectedName: 'qwen3.5:9b',
    installedModels: [{ id: 'ollama:qwen3.5:9b', runtime: 'ollama', name: 'qwen3.5:9b', sizeGb: 5.4, active: true }],
    owner11434: 'ollama', llmError: 'fetch failed',
  })
  assert.equal(h.state, 'installed-not-running')
  assert.equal(h.reachable, false)
  assert.equal(h.owner, 'ollama')
  assert.match(h.reason.en, /qwen3\.5:9b/)
  assert.match(h.reason.de, /qwen3\.5:9b/)
})

test('buildHealth: nothing installed says so instead of blaming a running service', () => {
  const h = lm.buildHealth({
    providerId: 'local', local: true, reachable: false,
    selectedName: 'qwen3:14b', installedModels: [], owner11434: null, llmError: 'ECONNREFUSED',
  })
  assert.equal(h.state, 'not-installed')
  assert.equal(h.owner, 'openlex')
  assert.match(h.reason.en, /no.*model.*installed/i)
})

test('buildHealth: port held by OpenLex is named OpenLex, never Ollama (F-05)', () => {
  const h = lm.buildHealth({
    providerId: 'local-server', local: true, reachable: false,
    selectedName: 'local', installedModels: [], owner11434: 'openlex', llmError: null,
  })
  assert.equal(h.owner, 'openlex')
  assert.equal(h.state, 'not-installed')
})

test('buildHealth: a remote provider is reported as remote, with its reachability', () => {
  const down = lm.buildHealth({ providerId: 'bedrock', local: false, reachable: false, selectedName: 'claude-sonnet', installedModels: [], owner11434: null, llmError: 'timeout' })
  assert.equal(down.state, 'remote')
  assert.equal(down.owner, 'remote')
  assert.equal(down.reachable, false)
  const up = lm.buildHealth({ providerId: 'bedrock', local: false, reachable: true, selectedName: 'claude-sonnet', installedModels: [], owner11434: null, llmError: null })
  assert.equal(up.state, 'remote')
  assert.equal(up.reachable, true)
})

test('detect: a supervisor on 11434 is owner=openlex, not "Ollama not running"', async () => {
  await withStub(supervisorLike, async () => {
    hits.length = 0
    const det = await lm.detect()
    assert.equal(hits[0], '/healthz', '/healthz is probed first (never force-spawns the model)')
    assert.ok(!hits.includes('/api/version'), '/api/version is not probed against the supervisor')
    assert.equal(det.ollama.owner, 'openlex')
    assert.equal(det.ollama.running, false, 'Ollama itself is not running')
    assert.equal(det.port11434Owner, 'openlex')
    assert.equal(det.openlexModel?.name, 'lotus-2-reasoning-q4_k_m')
    assert.ok(det.openlexModel?.sizeGb > 5)
    assert.deepEqual(det.ollama.models, [], 'the OpenLex model is not listed as an Ollama model')
  })
})

test('detect: a real Ollama on 11434 is owner=ollama with its real models only', async () => {
  await withStub(ollamaLike, async () => {
    const det = await lm.detect()
    assert.equal(det.ollama.owner, 'ollama')
    assert.equal(det.ollama.running, true)
    assert.equal(det.port11434Owner, 'ollama')
    assert.deepEqual(det.ollama.models.map((m) => m.name), ['qwen3.5:9b'])
  })
})

test('installed: placeholder duplicates collapse and at most one row is active', async () => {
  await withStub(ollamaLike, async () => {
    const { models } = await lm.installed()
    const names = models.map((m) => m.name)
    assert.equal(names.filter((n) => n === 'local').length, 0, 'no size-0 local placeholders')
    assert.ok(names.filter((n) => n === 'qwen3.5:9b').length <= 1)
    assert.ok(models.filter((m) => m.active).length <= 1, `at most one in use, got ${JSON.stringify(models.filter((m) => m.active))}`)
  })
})

test('health: end-to-end over the supervisor stub names OpenLex as owner', async () => {
  await withStub(supervisorLike, async () => {
    const h = await lm.health({ ok: false, models: [], error: 'ECONNREFUSED' })
    assert.equal(h.owner, 'openlex')
    assert.equal(h.reachable, false)
    assert.ok(['installed-not-running', 'not-installed', 'ready'].includes(h.state))
  })
})

test('buildHealth: unknown 11434 owner stays unknown, never defaults to Ollama (blocker 2)', () => {
  const h = lm.buildHealth({ providerId: 'local-server', local: true, reachable: false, selectedName: 'qwen3.5:9b', installedModels: [], owner11434: null, llmError: 'ECONNREFUSED' })
  assert.equal(h.owner, null)
  assert.equal(h.port11434Owner, null)
})

test('buildHealth: reachable without an installed entry is not "ready"', () => {
  const empty = lm.buildHealth({ providerId: 'local', local: true, reachable: true, selectedName: 'lotus-2-reasoning-q4_k_m', installedModels: [], owner11434: null, llmError: null })
  assert.equal(empty.state, 'not-installed')
  assert.equal(empty.reachable, false, 'not-ready local state must not read reachable')
  const some = lm.buildHealth({ providerId: 'local', local: true, reachable: true, selectedName: 'lotus-2-reasoning-q4_k_m', installedModels: [{ id: 'gguf:other.gguf', runtime: 'gguf', name: 'other', sizeGb: 4.0, active: false }], owner11434: null, llmError: null })
  assert.equal(some.state, 'installed-not-running')
})

test('buildHealth: a remote provider never inherits a local model (blocker 1)', () => {
  const h = lm.buildHealth({ providerId: 'bedrock', local: false, reachable: true, selectedName: 'eu.anthropic.claude-sonnet-4-5', installedModels: [{ id: 'gguf:lotus.gguf', runtime: 'gguf', name: 'lotus-2-reasoning-q4_k_m', sizeGb: 5.2, active: true }], owner11434: null, llmError: null })
  assert.equal(h.modelId, 'eu.anthropic.claude-sonnet-4-5')
  assert.equal(h.sizeGb, null)
  assert.equal(h.owner, 'remote')
})

test('health: a remote provider reports its own model, not the local GGUF (blocker 1)', async () => {
  const settingsPath = path.join(DATA, 'providers.json')
  fs.writeFileSync(settingsPath, JSON.stringify({ active: 'bedrock', overrides: {} }))
  try {
    const h = await lm.health({ ok: true, models: ['eu.anthropic.claude-sonnet-4-5'], error: null })
    assert.equal(h.owner, 'remote')
    assert.equal(h.modelId, 'eu.anthropic.claude-sonnet-4-5')
    assert.equal(h.reachable, true)
  } finally { fs.rmSync(settingsPath, { force: true }) }
})

test('health: local-server probes the configured endpoint and finds the supervisor model (majors 3+11)', async () => {
  await withStub(supervisorLike, async (port) => {
    const settingsPath = path.join(DATA, 'providers.json')
    fs.writeFileSync(settingsPath, JSON.stringify({ active: 'local-server', overrides: { 'local-server': { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'lotus-2-reasoning-q4_k_m' } } }))
    try {
      const h = await lm.health({ ok: false, models: [], error: 'key+policy ping only' })
      assert.equal(h.owner, 'openlex')
      assert.equal(h.reachable, true, 'the tags probe answered with a real model')
      assert.equal(h.modelId, 'lotus-2-reasoning-q4_k_m')
      assert.equal(h.state, 'ready')
    } finally { fs.rmSync(settingsPath, { force: true }) }
  })
})
