"use strict"
/**
 * Provider path independence (owner P0: inference end to end). A broken local
 * engine must not block a cloud answer and a broken cloud must not block the
 * local model. The router is exercised directly with injected provider runners,
 * so this is a Linux-only proof of the routing logic - the Windows runtime is
 * still unverified.
 *
 *   node --test sidecar/test/provider_path_independence.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'path-indep-'))
process.env.HOME = TMP
const DATA = path.join(TMP, 'data')
process.env.LEXVAULT_DATA_DIR = DATA
fs.mkdirSync(DATA, { recursive: true })

const { routed, retryable } = require('../src/llm')
const routing = require('../src/routing')

const writeRoutes = (fallback) => fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ routes: { roles: {}, rules: [], fallback } }))
const writeProviders = (active) => fs.writeFileSync(path.join(DATA, 'providers.json'), JSON.stringify({ active, overrides: {} }))
writeProviders('local')
const MESSAGES = [{ role: 'user', content: 'hello' }]
const engineError = () => Object.assign(new Error('the model did not start answering within 120s'), { code: 'FIRST_TOKEN_TIMEOUT' })

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }))

test('candidates keep both a local and a cloud provider', () => {
  writeRoutes(['local', 'openai'])
  const ids = routing.candidates({ role: 'plan' }).map((c) => c.provider.id)
  assert.deepEqual(ids, ['local', 'openai'])
})

test('broken local engine does not block the cloud answer', async () => {
  writeRoutes(['local', 'openai'])
  let local = 0
  let cloud = 0
  const res = await routed('chat', MESSAGES, {},
    async () => { local += 1; throw engineError() },
    async () => { cloud += 1; return { content: 'cloud answer' } })
  assert.equal(res.content, 'cloud answer')
  assert.equal(local, 1)
  assert.equal(cloud, 1)
})

test('broken cloud provider does not block the local answer', async () => {
  writeRoutes(['openai', 'local'])
  writeProviders('openai')
  let local = 0
  const res = await routed('chat', MESSAGES, {},
    async () => { local += 1; return { content: 'local answer' } },
    async () => { throw Object.assign(new Error('OpenAI: no API key set (Settings → Model provider)'), { code: 'NO_KEY' }) })
  assert.equal(res.content, 'local answer')
  assert.equal(local, 1)
})

test('a cloud auth/route error (HTTP 401) falls through to local', async () => {
  writeRoutes(['openai', 'local'])
  writeProviders('openai')
  const res = await routed('chat', MESSAGES, {},
    async () => ({ content: 'local answer' }),
    async () => { throw new Error('OpenAI → HTTP 401: invalid api key') })
  assert.equal(res.content, 'local answer')
  writeProviders('local')
})

test('a local engine failure before the model call falls through to cloud', async () => {
  writeRoutes(['local', 'openai'])
  let local = 0
  const res = await routed('chat', MESSAGES, {
    ensureLocal: async () => { throw Object.assign(new Error('local engine unavailable: model not installed'), { code: 'MODEL_MISSING' }) },
  },
  async () => { local += 1; return { content: 'local answer' } },
  async () => ({ content: 'cloud answer' }))
  assert.equal(res.content, 'cloud answer')
  assert.equal(local, 0, 'the local model call is never reached')
})

test('when both paths fail the error surfaces (no empty answer)', async () => {
  writeRoutes(['local', 'openai'])
  await assert.rejects(
    routed('chat', MESSAGES, {},
      async () => { throw engineError() },
      async () => { throw Object.assign(new Error('OpenAI: no API key set'), { code: 'NO_KEY' }) }),
    (err) => {
      assert.match(String(err.code || err.message), /NO_KEY|no API key/)
      return true
    },
  )
})

test('retryable covers every typed engine failure and cloud auth errors', () => {
  for (const code of ['MODEL_MISSING', 'BINARY_MISSING', 'SPAWN_FAILED', 'EXITED_EARLY', 'HEALTH_TIMEOUT', 'FIRST_TOKEN_TIMEOUT', 'STREAM_IDLE_TIMEOUT', 'EMPTY_REPLY', 'ENGINE_UNAVAILABLE']) {
    assert.equal(retryable(Object.assign(new Error('x'), { code })), true, code)
  }
  assert.equal(retryable(new Error('OpenAI → HTTP 401: invalid api key')), true)
  assert.equal(retryable(new Error('HTTP 503: overloaded')), true)
  assert.equal(retryable(new Error('The operation was aborted')), false)
})

test('wiring: /api/chat does not pre-gate on the local engine and passes ensureLocal', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8')
  const chat = src.slice(src.indexOf("p === '/api/chat'"), src.indexOf("// Sandboxed workspace", src.indexOf("p === '/api/chat'")))
  assert.ok(!/if \(!ready\?\.ok\)/.test(chat), 'no unconditional engine pre-gate in /api/chat')
  assert.match(chat, /const ensureLocal = async \(\) =>/)
  assert.match(chat, /runAction\(context, body\.message, out, \{ signal: ac\.signal, skill, agent, sessionId: session\.id, ensureLocal \}\)/)
})
