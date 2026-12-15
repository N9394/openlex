"use strict"
/**
 * Item 78: unwrapped thinkChat sites degrade (no uncaught reject, no canary leak)
 * when the provider fails persistently. Pins the 7 unwrapped sites from the
 * item73+75 census (agent.js): PLAN :502, truncated-plan retry :576, unknown-tool
 * steer :606, WRITE :851, write force-decision :870, write-truncated retry :900,
 * rewrite hard-retry :910. Hop :781 is already wrapped (regression guard).
 *
 *   node --test test/agent_unavailable_degrade.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-agent-wrap-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

const CANARY = 'CANARY78_BODY_SECRET'
let replies = []
let seen = []
const model = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(raw) } catch {}
    seen.push(body)
    const next = replies.length ? replies.shift() : { type: '500' }
    if (next.type === '500') {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: `boom ${CANARY}` } }))
    }
    if (next.type === '400') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: `bad ${CANARY}` } }))
    }
    const content = next.content || 'ok'
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`)
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
})

let runAction
function captureWarns(fn) {
  const warns = []
  const orig = console.warn
  console.warn = (...a) => { warns.push(a.map(String).join(' ')) }
  return Promise.resolve().then(fn).then(
    (v) => { console.warn = orig; return { v, warns } },
    (e) => { console.warn = orig; throw e }
  )
}

const ctxFor = (msg = 'hello') => ({
  doc: { docId: `d-${Math.random()}`, text: '§ 1 The Seller shall deliver.\n\n§ 2 The Buyer shall pay.', sections: [], name: 't.txt' },
  memory: null, session: null, summary: () => '',
})

async function runArm(script, message = 'hello') {
  replies = script.slice()
  seen = []
  const events = []
  const { v, warns } = await captureWarns(async () => runAction(ctxFor(message), message, (e) => events.push(e), { signal: new AbortController().signal }))
  return { result: v, warns, events, seen }
}

function assertNoCanary(texts, label) {
  for (const t of texts) assert.ok(!String(t).includes(CANARY), `${label} leaked canary: ${String(t).slice(0, 120)}`)
}

let origSettings
test.before(async () => {
  await new Promise((r) => model.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  origSettings = JSON.parse(JSON.stringify(settings.load()))
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'openai' })
  ;({ runAction } = require('../src/agent'))
})

test.after(() => {
  try { require('../src/providers/settings').save(origSettings) } catch {}
  model.close()
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('plan-k1 (site :502): persistent 500 -> resolves with unavailable answer, no canary', async () => {
  const { result, warns } = await runArm([{ type: '500' }])
  assert.equal(typeof result.text, 'string')
  assert.match(result.text, /temporarily unavailable/i)
  assertNoCanary([result.text, ...warns], 'plan-k1')
})

test('plan-400 (non-retryable, item81 addendum): 400 -> resolves unavailable, no canary', async () => {
  const { result, warns } = await runArm([{ type: '400' }])
  assert.equal(typeof result.text, 'string')
  assert.match(result.text, /temporarily unavailable/i)
  assertNoCanary([result.text, ...warns], 'plan-400')
})

test('truncPlan-k2 (site :576): truncated plan then 500 on retry -> falls through to write, resolves', async () => {
  // req1: planning returns truncated JSON tool-call; req2: retry fails 500; req3: write phase would run but fails 500 -> unavailable
  const { result, warns } = await runArm([
    { type: 'ok', content: '{"tool":"get_document_map","args":{' }, // truncated
    { type: '500' }, // retry at :576
    { type: '500' }, // write phase :851 after fall-through
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'truncPlan-k2')
})

test('steer-k2 (site :606): unknown tool then 500 on steer -> falls through to write, resolves', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: '{"tool":"no_such_tool_probe","args":{}}' },
    { type: '500' }, // steer at :606
    { type: '500' }, // write phase :851
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'steer-k2')
})

test('write-k2 (site :851): plan ok, write 500 -> resolves with unavailable answer, no canary', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: 'I will answer directly.' }, // plan (no tool call)
    { type: '500' }, // write :851
  ])
  assert.equal(typeof result.text, 'string')
  assert.match(result.text, /temporarily unavailable/i)
  assertNoCanary([result.text, ...warns], 'write-k2')
})

test('writeForce-k3 (site :870): plan ok, write returns tool call, force 500 -> resolves, no canary', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: 'I need to look.' }, // plan -> no tool, goes to write
    { type: 'ok', content: '{"tool":"search_law","args":{"query":"delivery"}}' }, // write returns tool call -> force decision
    { type: '500' }, // force :870
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'writeForce-k3')
})

test('writeTrunc-k3 (site :900): write truncated JSON then retry 500 -> resolves with fallback, no canary', async () => {
  const truncated = '{"tool":"propose_suggestions","args":{"suggestions":[{"summary":"x","type":"flag-favoring","sectionIndex":0,"anchor":{"text":"The Seller shall deliver."},"proposed_text":"ok"'
  const { result, warns } = await runArm([
    { type: 'ok', content: 'Plan prose.' }, // plan
    { type: 'ok', content: truncated }, // write returns truncated JSON
    { type: '500' }, // retry :900
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'writeTrunc-k3')
})

test('writeHard-k3 (site :910): rewrite ask, write prose, hard-retry 500 -> resolves, no canary', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: 'I will rewrite it.' }, // plan
    { type: 'ok', content: 'Here is a rewritten clause in prose, not a suggestion JSON.' }, // write prose (bad for rewrite)
    { type: '500' }, // hard retry :910
  ], 'rewrite clause 1 to be shorter')
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'writeHard-k3')
})

test('truncPlan-400 (site :576, non-retryable): truncated plan then 400 on retry -> falls through to write, resolves', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: '{"tool":"get_document_map","args":{' }, // truncated
    { type: '400' }, // retry at :576
    { type: '500' }, // write phase :851 after fall-through
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'truncPlan-400')
})

test('steer-400 (site :606, non-retryable): unknown tool then 400 on steer -> falls through to write, resolves', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: '{"tool":"no_such_tool_probe","args":{}}' },
    { type: '400' }, // steer at :606
    { type: '500' }, // write phase :851
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'steer-400')
})

test('write-400 non-retryable (site :851, item81 class): 400 on write -> resolves unavailable, no canary', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: 'Plan prose.' },
    { type: '400' },
  ])
  assert.equal(typeof result.text, 'string')
  assert.match(result.text, /temporarily unavailable/i)
  assertNoCanary([result.text, ...warns], 'write-400')
})

test('healthy control: normal plan+write resolves with answer', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: 'Sure, here is the answer.' }, // plan (prose, no rewrite)
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'healthy')
})

test('hop-k2-then-write-500 (item73 degrade-then-escape composed): hop degrades, write fails -> resolves, no canary', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: '{"tool":"get_document_map","args":{}}' }, // plan: tool call
    { type: '500' }, // hop at :781 fails -> wrapped degrade/break
    { type: '500' }, // write at :851 fails -> wrapped degrade
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'hop-k2-composed')
})

test('writeForce-400 (site :870, non-retryable): plan ok, write tool-call, force 400 -> resolves, no canary', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: 'I need to look.' }, // plan -> no tool, goes to write
    { type: 'ok', content: '{"tool":"search_law","args":{"query":"delivery"}}' }, // write returns tool call -> force decision
    { type: '400' }, // force :870 non-retryable
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'writeForce-400')
})

test('writeTrunc-400 (site :900, non-retryable): write truncated JSON then retry 400 -> resolves fallback, no canary', async () => {
  const truncated = '{"tool":"propose_suggestions","args":{"suggestions":[{"summary":"x","type":"flag-favoring","sectionIndex":0,"anchor":{"text":"The Seller shall deliver."},"proposed_text":"ok"'
  const { result, warns } = await runArm([
    { type: 'ok', content: 'Plan prose.' }, // plan
    { type: 'ok', content: truncated }, // write returns truncated JSON
    { type: '400' }, // retry :900 non-retryable
  ])
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'writeTrunc-400')
})

test('writeHard-400 (site :910, non-retryable): rewrite ask, prose write, hard-retry 400 -> resolves, no canary', async () => {
  const { result, warns } = await runArm([
    { type: 'ok', content: 'I will rewrite it.' }, // plan
    { type: 'ok', content: 'Here is a rewritten clause in prose, not a suggestion JSON.' }, // write prose (bad for rewrite)
    { type: '400' }, // hard retry :910 non-retryable
  ], 'rewrite clause 1 to be shorter')
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.length > 0)
  assertNoCanary([result.text, ...warns], 'writeHard-400')
})
