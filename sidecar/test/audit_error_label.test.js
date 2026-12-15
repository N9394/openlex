"use strict"
/**
 * Audit-log failure lines carry a code label, never the provider error body
 * (item120). policy.js promises the chained audit log is metadata only
 * (provider, model, matter, sizes, decision); the `error` field on a failed
 * llm.js call must therefore be `HTTP <status>` / code / name — a provider
 * 500 body echoing prompt fragments must not land in llm-calls.jsonl.
 *
 *   node --test test/audit_error_label.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-audit-label-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

const CANARY = 'CANARY120AUDIT provider echoed the prompt'
let mode = 'fail500'

const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    if (mode === 'fail500') {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: CANARY } }))
    }
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ data: [{ id: 'gpt-x' }] }))
    }
    const content = 'OK reply'
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
  })
})

let llm, policy
const auditText = () => {
  const p = path.join(DATA, 'audit', 'llm-calls.jsonl')
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
}
const auditLines = () => auditText().split('\n').filter(Boolean).map((l) => JSON.parse(l))

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  fs.mkdirSync(path.join(DATA, 'workspace'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ prices: { 'gpt-x': { input: 1, output: 10, currency: 'EUR' } } }))
  const settings = require('../src/providers/settings')
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'openai' })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  llm = require('../src/llm')
})
test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

test('chat 500+canary: audit failure line is HTTP 500, canary absent from llm-calls.jsonl', async () => {
  mode = 'fail500'
  await assert.rejects(() => policy.withMatter(null, () => llm.chat([{ role: 'user', content: 'hello' }])))
  assert.ok(!auditText().includes(CANARY), 'canary reached the audit log')
  assert.ok(auditLines().some((l) => l.provider === 'openai' && l.ok === false && l.error === 'HTTP 500' && l.call === 'chat'), `no HTTP 500 audit line: ${auditText()}`)
})

test('testProvider 500+canary: audit failure line is HTTP 500, canary absent', async () => {
  mode = 'fail500'
  await assert.rejects(() => llm.testProvider('openai'))
  assert.ok(!auditText().includes(CANARY), 'canary reached the audit log')
  assert.ok(auditLines().some((l) => l.provider === 'openai' && l.call === 'test' && l.ok === false && l.error === 'HTTP 500'), `no HTTP 500 test audit line: ${auditText()}`)
})

test('auditError branches: validated status/code/name tokens only, never message text', () => {
  const a = llm.auditError
  assert.strictEqual(a({ status: 500 }), 'HTTP 500')
  assert.strictEqual(a({ status: 0, code: 'ECONNRESET' }), 'ECONNRESET')
  assert.strictEqual(a({ status: '500', code: 'X1' }), 'X1')
  assert.strictEqual(a({ status: 9999, name: 'TypeError' }), 'TypeError')
  assert.strictEqual(a({ name: 'AbortError' }), 'AbortError')
  assert.strictEqual(a(new Error(CANARY)), 'Error')
  assert.strictEqual(a({ code: { toString: () => CANARY } }), 'Error')
  assert.strictEqual(a({ code: 'has spaces and ' + CANARY }), 'Error')
  assert.strictEqual(a({ name: 'x'.repeat(70) }), 'Error')
  assert.strictEqual(a(null), 'Error')
  assert.strictEqual(a('boom'), 'Error')
  assert.strictEqual(a({ get status() { throw new Error('trap') } }), 'Error')
})

test('healthy control: chat resolves and the ok audit line carries no error field', async () => {
  mode = 'ok'
  const before = auditText()
  const text = await policy.withMatter(null, () => llm.chat([{ role: 'user', content: 'hello' }]))
  assert.match(text, /OK reply/)
  const fresh = auditText().slice(before.length)
  assert.ok(!fresh.includes(CANARY))
  const freshLines = fresh.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.ok(freshLines.some((l) => l.provider === 'openai' && l.ok === true && l.call === 'chat' && !('error' in l)), `no clean ok audit line: ${fresh}`)
})
