"use strict"
/**
 * OpenCode Go session header + honest Test connection (owner P0).
 *
 * OpenCode Go requires x-opencode-session on every chat request (400
 * MissingSessionID before auth) and its /models list is public, so the old
 * Test reported success with no or a wrong key. This exercises the real
 * OpenAI-compatible adapter against a local fake gateway.
 *
 *   node --test sidecar/test/go_session_header.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'go-session-'))
process.env.HOME = TMP
const DATA = path.join(TMP, 'data')
process.env.LEXVAULT_DATA_DIR = DATA
fs.mkdirSync(DATA, { recursive: true })

const settings = require('../src/providers/settings')
settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
const openai = require('../src/providers/openai')

const seen = [] // { method, url, headers }
const server = http.createServer((req, res) => {
  seen.push({ method: req.method, url: req.url, headers: req.headers })
  if (req.method === 'GET' && req.url === '/models') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }, { id: 'deepseek-v4.1-flash' }] }))
    return
  }
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    if (!req.headers['x-opencode-session'] && !req.headers['x-my-session']) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'MissingSessionID', message: 'Request is missing x-opencode-session' } }))
      return
    }
    if (req.headers.authorization !== 'Bearer good-key') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'OpenCode Go requires an API key' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }))
  })
})

let provider
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  fs.writeFileSync(path.join(DATA, 'providers.json'), JSON.stringify({ active: 'custom', overrides: { custom: { baseUrl: `http://127.0.0.1:${port}`, model: 'glm-5.3' } } }))
  provider = settings.resolve('custom')
})

test.after(() => {
  server.closeAllConnections?.()
  server.close()
  fs.rmSync(TMP, { recursive: true, force: true })
})

const lastChat = () => [...seen].reverse().find((r) => r.url.endsWith('/chat/completions'))
const MESSAGES = [{ role: 'user', content: 'hello' }]

test('a chat request carries the conversation id in x-opencode-session', async () => {
  await openai.complete(provider, 'good-key', MESSAGES, { sessionId: 'app:m1:conv-123', maxTokens: 8 })
  const req = lastChat()
  assert.equal(req.headers['x-opencode-session'], 'app:m1:conv-123')
  assert.equal(req.headers.authorization, 'Bearer good-key')
})

test('no conversation id, no session header - and the Go-style gateway refuses (400)', async () => {
  await assert.rejects(() => openai.complete(provider, 'good-key', MESSAGES, { maxTokens: 8 }), /MissingSessionID/)
  assert.equal(lastChat().headers['x-opencode-session'], undefined)
})

test('the header name is configurable, and empty disables it', async () => {
  settings.update({ provider: 'custom', overrides: { sessionHeader: 'x-my-session' } })
  provider = settings.resolve('custom')
  await openai.complete(provider, 'good-key', MESSAGES, { sessionId: 'conv-9', maxTokens: 8 })
  assert.equal(lastChat().headers['x-my-session'], 'conv-9')
  assert.equal(lastChat().headers['x-opencode-session'], undefined)
  settings.update({ provider: 'custom', overrides: { sessionHeader: '' } })
  provider = settings.resolve('custom')
  await assert.rejects(() => openai.complete(provider, 'good-key', MESSAGES, { sessionId: 'conv-9', maxTokens: 8 }), /MissingSessionID/)
  assert.equal(lastChat().headers['x-my-session'], undefined)
  settings.update({ provider: 'custom', overrides: { sessionHeader: 'x-opencode-session' } })
  provider = settings.resolve('custom')
})

test('the session header is scoped to the Go/custom endpoint', async () => {
  const other = { id: 'openai', kind: 'openai', baseUrl: provider.baseUrl, model: 'glm-5.3', label: 'OpenAI' }
  // The fake gateway refuses a request without the session header (like Go), which
  // proves a non-custom OpenAI-compatible provider did not get one.
  await assert.rejects(() => openai.complete(other, 'good-key', MESSAGES, { sessionId: 'conv-other', maxTokens: 8 }), /MissingSessionID/)
  assert.equal(lastChat().headers['x-opencode-session'], undefined)
  // An explicit header name opts any provider in, the same switch as H6.
  await openai.complete({ ...other, sessionHeader: 'x-my-session' }, 'good-key', MESSAGES, { sessionId: 'conv-other', maxTokens: 8 })
  assert.equal(lastChat().headers['x-my-session'], 'conv-other')
})

test('Test connection validates the key on an authenticated call, never on the public model list', async () => {
  const chatsBefore = seen.filter((r) => r.url.endsWith('/chat/completions')).length
  // No key: reachable, but the credential is explicitly not validated (no text sent).
  const noKey = await openai.test(provider, null)
  assert.equal(noKey.ok, true)
  assert.equal(noKey.credential_validated, false)
  assert.match(noKey.note, /credential not validated/)
  assert.equal(seen.filter((r) => r.url.endsWith('/chat/completions')).length, chatsBefore)
  // A wrong key is rejected on the authenticated call (not silently "reachable").
  await assert.rejects(() => openai.test(provider, 'wrong-key'), /authentication|401|invalid/i)
  // A valid key is validated on an authenticated call (not on the public model list).
  const withKey = await openai.test(provider, 'good-key')
  assert.equal(withKey.ok, true)
  assert.equal(withKey.credential_validated, true)
  assert.ok(withKey.models.includes('glm-5.3'))
})

test('the API key never appears in console output', async () => {
  const lines = []
  const saved = { log: console.log, warn: console.warn, error: console.error }
  console.log = (...a) => lines.push(a.join(' '))
  console.warn = (...a) => lines.push(a.join(' '))
  console.error = (...a) => lines.push(a.join(' '))
  try {
    await openai.complete(provider, 'good-key', MESSAGES, { sessionId: 'conv-log', maxTokens: 8 })
    await openai.test(provider, 'good-key').catch(() => {})
  } finally {
    Object.assign(console, saved)
  }
  assert.ok(lines.every((l) => !l.includes('good-key')), `key leaked: ${lines.join(' | ')}`)
})
