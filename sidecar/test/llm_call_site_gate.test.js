"use strict"
/**
 * llm call-site gates (item 158, census G1/G3):
 *
 * G1 — llm.prepare() itself refuses a non-local provider for a privileged
 * or local-only matter, independent of routing choices and of the policy
 * layer's verdict (defence in depth at the call site every matter-content
 * cloud call through the llm facade passes through; testProvider sends
 * no client data and is not gated here).
 * G3 — redaction_check.assertChecked() fails closed when a check is due
 * and no same-matter confirmed review is in context, whenever a redaction
 * context was established (gated or not, cross-matter included). Bare
 * internal calls with no redaction context keep automatic redaction, the
 * contract pinned in policy_entry_selfwrap.test.js.
 *
 *   node --test test/llm_call_site_gate.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-llmgate-'))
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
const check = require('../src/redaction_check')
const llm = require('../src/llm')

const priv = matters.create({ title: 'Privileged', privileged: true })
const normal = matters.create({ title: 'Normal' })
const chat = () => llm.chat([{ role: 'user', content: 'hello' }])
const writePolicy = (obj) => {
  fs.mkdirSync(path.dirname(policy.POLICY_PATH), { recursive: true })
  fs.writeFileSync(policy.POLICY_PATH, JSON.stringify(obj, null, 2))
}

test('G1: privileged matter + tampered allow-list policy file — blocked at the llm call site, zero hits', async () => {
  writePolicy({ default: { mode: 'allow-list', providers: ['openai'] }, matters: {} })
  const before = hits
  await assert.rejects(policy.withMatter(priv.id, chat), (e) => e.code === 'POLICY_BLOCKED' && /llm call-site/.test(e.message))
  assert.strictEqual(hits, before)
})

test('G1: privileged matter stays blocked even when policy.check says allowed (call-site independence)', async () => {
  policy.setRule(normal.id, { mode: 'allow-list', providers: ['openai'] })
  const real = policy.check
  policy.check = () => ({ allowed: true, reason: 'stubbed', rule: { mode: 'allow-list', providers: ['openai'] } })
  const before = hits
  try {
    await assert.rejects(policy.withMatter(priv.id, chat), (e) => e.code === 'POLICY_BLOCKED' && /privileged/.test(e.message))
  } finally { policy.check = real }
  assert.strictEqual(hits, before)
})

test('G1: local-only ordinary matter stays blocked even when policy.check says allowed', async () => {
  writePolicy({ default: { mode: 'local-only' }, matters: { [normal.id]: { mode: 'allow-list', providers: ['openai'] } } })
  const localOnly = matters.create({ title: 'Local only' }) // default rule: local-only
  assert.strictEqual(policy.ruleFor(localOnly.id).mode, 'local-only')
  const real = policy.check
  policy.check = () => ({ allowed: true, reason: 'stubbed', rule: { mode: 'allow-list', providers: ['openai'] } })
  const before = hits
  try {
    await assert.rejects(policy.withMatter(localOnly.id, chat), (e) => e.code === 'POLICY_BLOCKED' && /local-only/.test(e.message))
  } finally { policy.check = real }
  assert.strictEqual(hits, before)
})

test('G3: established non-gated context without a confirmed review fails closed (CHECK_NEEDED, zero hits)', async () => {
  assert.deepStrictEqual(check.needed(normal.id), { needed: true, locked: false })
  const before = hits
  await assert.rejects(
    policy.withRedaction({ gated: false, review: null }, () => policy.withMatter(normal.id, chat)),
    (e) => e.code === 'CHECK_NEEDED',
  )
  assert.strictEqual(hits, before)
})

test('G3: chatStream is gated the same way (no review in context, zero hits)', async () => {
  const drain = async () => { for await (const _ of llm.chatStream([{ role: 'user', content: 'hello' }])) { /* collect */ } }
  const before = hits
  await assert.rejects(
    check.within(check.gate(normal.id, null), () => policy.withMatter(normal.id, drain)),
    (e) => e.code === 'CHECK_NEEDED',
  )
  assert.strictEqual(hits, before)
})

test('G3: gated context without a confirmed review still fails closed', async () => {
  const before = hits
  await assert.rejects(
    check.within(check.gate(normal.id, null), () => policy.withMatter(normal.id, chat)),
    (e) => e.code === 'CHECK_NEEDED',
  )
  assert.strictEqual(hits, before)
})

test('G3: a confirmed same-matter review lets the call out', async () => {
  const r = await check.prepare({ matterId: normal.id, items: [{ name: 'Your question', text: 'hello' }] })
  check.confirm(r.id, {})
  const g = check.gate(normal.id, r.id)
  assert.ok(g.needed && !g.block)
  const before = hits
  const out = await check.within(g, () => policy.withMatter(normal.id, chat))
  assert.strictEqual(out, 'ok')
  assert.strictEqual(hits, before + 1)
})

test('G3: assertChecked rejects a cross-matter confirmed review, accepts its own', async () => {
  const other = matters.create({ title: 'Other' })
  policy.setRule(other.id, { mode: 'allow-list', providers: ['openai'] })
  const r = await check.prepare({ matterId: other.id, items: [{ name: 'Your question', text: 'hello' }] })
  check.confirm(r.id, {})
  const gOther = check.gate(other.id, r.id)
  assert.ok(gOther.needed && !gOther.block)
  check.within(gOther, () => {
    assert.doesNotThrow(() => check.assertChecked(other.id))
    assert.throws(() => check.assertChecked(normal.id), (e) => e.code === 'CHECK_NEEDED')
  })
  // A manually established context carrying another matter's confirmed
  // review is likewise rejected for this matter (defence in depth).
  policy.withRedaction({ gated: true, review: { status: 'confirmed', matterId: other.id } }, () => {
    assert.doesNotThrow(() => check.assertChecked(other.id))
    assert.throws(() => check.assertChecked(normal.id), (e) => e.code === 'CHECK_NEEDED')
  })
})

test('G1: a corrupt matters store fails closed for a named matter at the llm call site', async () => {
  const path2 = require('../src/matters').MATTERS_PATH
  const saved = fs.readFileSync(path2, 'utf8')
  const before = hits
  try {
    fs.writeFileSync(path2, '{corrupt')
    await assert.rejects(policy.withMatter(priv.id, chat), (e) => e.code === 'POLICY_BLOCKED' && /privileged/.test(e.message))
    assert.strictEqual(hits, before)
  } finally { fs.writeFileSync(path2, saved) }
})

test('automatic path: a bare internal call (no request/gate context) still sends with automatic redaction', async () => {
  const before = hits
  const out = await policy.withMatter(normal.id, chat)
  assert.strictEqual(out, 'ok')
  assert.strictEqual(hits, before + 1)
})
