"use strict"
/**
 * Privileged-matter fail-closed pins (security audit F1 + F7b).
 *
 * A privileged matter must never reach a cloud provider, whatever state
 * policy.json and matters.json are in: an invalid saved rule, a loosened
 * rule written by an older version or by hand, or a failed audit write
 * must all fail closed — the call is blocked before any byte is sent.
 *
 *   node --test test/policy_privileged.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-privpolicy-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

let hits = 0
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    hits++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  })
})

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'openai' })
})
test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

const policy = require('../src/policy')
const matters = require('../src/matters')
const llm = require('../src/llm')
const chain = require('../src/chain')

const CLOUD = { id: 'anthropic', local: false }
const writePolicy = (obj) => {
  fs.mkdirSync(path.dirname(policy.POLICY_PATH), { recursive: true })
  fs.writeFileSync(policy.POLICY_PATH, JSON.stringify(obj, null, 2))
}

test('(a) bogus saved rule + cloud default: a privileged matter still denies cloud', () => {
  const priv = matters.create({ title: 'Investigation A', privileged: true })
  // Hand-corrupt the saved rule; the default would allow the cloud provider.
  writePolicy({ default: { mode: 'allow-list', providers: ['anthropic'] }, matters: { [priv.id]: { mode: 'bogus' } } })
  const res = policy.check(CLOUD, priv.id)
  assert.strictEqual(res.allowed, false)
  assert.strictEqual(policy.ruleFor(priv.id).mode, 'local-only')
})

test('(c) persisted allow-list rule on a privileged matter: check denies cloud', () => {
  const priv = matters.create({ title: 'Investigation C', privileged: true })
  // A loosened rule persisted anyway (older version, hand edit).
  writePolicy({ default: { mode: 'local-only' }, matters: { [priv.id]: { mode: 'allow-list', providers: ['anthropic'] } } })
  const res = policy.check(CLOUD, priv.id)
  assert.strictEqual(res.allowed, false)
  assert.match(res.reason, /privileged/)
  assert.strictEqual(policy.ruleFor(priv.id).mode, 'local-only')
  // Local providers stay available to the privileged matter.
  assert.strictEqual(policy.check({ id: 'ollama', local: true }, priv.id).allowed, true)
})

test('(b) setRule throws during privileged create: no rule-less privileged matter persists', () => {
  const before = matters.list({ includeClosed: true }).filter((m) => m.privileged).length
  const real = policy.setRule
  policy.setRule = () => { throw new Error('policy store unavailable (test)') }
  try {
    assert.throws(() => matters.create({ title: 'Investigation B', privileged: true }), /policy store unavailable/)
  } finally {
    policy.setRule = real
  }
  const after = matters.list({ includeClosed: true }).filter((m) => m.privileged).length
  assert.strictEqual(after, before)
})

test('(c) llm.chat for a privileged matter never reaches the cloud server', async () => {
  const priv = matters.create({ title: 'Investigation C2', privileged: true })
  writePolicy({ default: { mode: 'allow-list', providers: ['openai'] }, matters: { [priv.id]: { mode: 'allow-list', providers: ['openai'] } } })
  const before = hits
  await assert.rejects(policy.withMatter(priv.id, () => llm.chat([{ role: 'user', content: 'secret' }], { maxTokens: 16 })))
  assert.strictEqual(hits, before)
})

test('corrupt matters.json: the privileged lookup fails closed, not open', () => {
  const raw = fs.readFileSync(matters.MATTERS_PATH, 'utf8')
  writePolicy({ default: { mode: 'allow-list', providers: ['anthropic'] }, matters: {} })
  fs.writeFileSync(matters.MATTERS_PATH, '{corrupt')
  try {
    const res = policy.check(CLOUD, 'm_anything')
    assert.strictEqual(res.allowed, false)
  } finally {
    fs.writeFileSync(matters.MATTERS_PATH, raw)
  }
})

test('(d) a failed audit write blocks the cloud call before anything is sent', async () => {
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  const real = chain.append
  chain.append = () => { throw new Error('audit storage full (test)') }
  const before = hits
  try {
    await assert.rejects(policy.withMatter(null, () => llm.chat([{ role: 'user', content: 'hello' }], { maxTokens: 16 })), /audit storage full/)
  } finally {
    chain.append = real
    chain.reset()
  }
  assert.strictEqual(hits, before)
})

const auditChatLines = () => fs.readFileSync(policy.AUDIT_PATH, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.provider === 'openai' && e.call === 'chat')

test('positive control: audit writes work again and the call goes through', async () => {
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  const before = hits
  const beforeLines = auditChatLines().length
  assert.strictEqual(await policy.withMatter(null, () => llm.chat([{ role: 'user', content: 'hello' }], { maxTokens: 16 })), 'ok')
  assert.strictEqual(hits, before + 1)
  const fresh = auditChatLines().slice(beforeLines)
  assert.strictEqual(fresh.length, 2, 'exactly one pre-send line and one outcome line')
  assert.strictEqual(fresh[0].preSend, true)
  assert.strictEqual(fresh[0].decision, 'allowed')
  assert.strictEqual(fresh[1].preSend, undefined)
  assert.strictEqual(fresh[1].ok, true)
})

test('record: a preSend + outcome pair counts as one standalone failed call, not two', () => {
  const record = require('../src/record')
  policy.audit({ provider: 'anthropic', model: 'claude-x', matter: null, call: 'chat', decision: 'allowed', preSend: true })
  policy.audit({ provider: 'anthropic', model: 'claude-x', matter: null, call: 'chat', decision: 'allowed', ok: false })
  const entries = record.build(null).filter((e) => String(e.id).endsWith('_anthropic'))
  assert.strictEqual(entries.length, 1)
  assert.ok(!entries[0].title.includes('(2×)'), `title was: ${entries[0].title}`)
  assert.strictEqual(entries[0].outcome, 'failed')
  const ai = entries[0].ai || []
  assert.strictEqual(ai.reduce((n, s) => n + (s.calls || 0), 0), 1, 'one AI call counted, not two')
})
