"use strict"
/**
 * Error-path console labels: provider/tool error MESSAGES embed a body
 * excerpt (providers/common.js httpError slice-300; local/embeddings slices
 * 200/120) and must never reach the console. Every warn site logs a
 * code/status-only label instead (err.status ?? err.code ?? err.name).
 *
 * Pins distilled from the measured Polar probes (items 63/71/72 @97c6dc65,
 * @e9ba2272, @26ce97d4 — canary=1 at every site below before the fix):
 * llm routed-retry warn, agent hop warn, agent tool-fail warn (via the
 * production search_law/embeddings escape), judge x2, local primary warn,
 * embeddings backend warns — plus the construction pins that local and
 * embeddings errors now carry .status for the label to render.
 *
 *   node --test test/errlabels.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-errlabels-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'
const WS = path.join(DATA, 'workspace')
fs.mkdirSync(WS, { recursive: true })
fs.writeFileSync(path.join(WS, 'note.md'), 'Rent EUR 1250 monthly.\n')

const CANARY = 'CANARY70LABEL'
const errBody = (canary = CANARY) => JSON.stringify({ error: { message: `${canary} upstream exploded` } })

let mode = 'ok' // ok | llm-retry | all-500 | judge-ctrl | hop | local-surface | embeddings-500 | searchlaw
let canary = CANARY
const replies = []
const requests = []
let chatCount = 0

const model = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(raw) } catch { /* probes have no body */ }
    const pathname = (req.url || '').split('?')[0]
    const send500 = (t) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(t) }
    const send200 = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }

    if (mode === 'local-surface') {
      requests.push(`${req.method} ${pathname}`)
      if (req.method === 'GET') return send200({ models: [{ name: 'lotus' }] })
      const isProbe = body.messages && body.messages[0] && body.messages[0].content === 'ping'
      if (isProbe) return send500('{"error":"probe path"}')
      return send500(errBody(canary))
    }

    if (pathname.includes('/embeddings') || pathname === '/api/hybrid') {
      requests.push(pathname)
      if (mode === 'embeddings-500' || mode === 'searchlaw') return send500(errBody(canary))
      return send200({ dense: [0.1, 0.2], sparse: { indices: [], values: [] }, data: [{ embedding: [0.1, 0.2] }] })
    }
    if (pathname === '/' && req.method === 'GET') { requests.push(pathname); return send200({ status: 'ready', service: 'fake' }) }
    if (pathname.includes('/tags')) { requests.push(pathname); return send200({ models: [{ name: 'lotus' }] }) }

    // chat completions (OpenAI-compatible surface)
    requests.push(body.model || null)
    chatCount++
    if (mode === 'llm-retry') {
      if (body.model === 'model-a') return send500(errBody(canary))
      return send200({ choices: [{ message: { content: 'ok-b' } }] })
    }
    if (mode === 'all-500') return send500(errBody(canary))
    if (mode === 'judge-ctrl') return send200({ choices: [{ message: { content: '{"ok":true,"problems":[]}' } }] })
    if (mode === 'hop' && chatCount >= 2) return send500(errBody(canary))
    const content = replies.length ? replies.shift() : 'Done.'
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`)
    }
    return send200({ choices: [{ message: { content } }] })
  })
})

let settings, policy, matterId, perms
let llm, judge, local, embeddings, runAction, Document

test.before(async () => {
  await new Promise((r) => model.listen(0, '127.0.0.1', r))
  const port = model.address().port
  // local.js/embeddings.js read their base URLs from env at require time.
  process.env.LEXVAULT_LLM_URL = `http://127.0.0.1:${port}`
  process.env.LEXVAULT_LLM_URL_STRICT = '1'
  process.env.LEXVAULT_EMBEDDINGS_URL = `http://127.0.0.1:${port}`
  settings = require('../src/providers/settings')
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'openai' })
  require('../src/workspace').setBase(WS)
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  matterId = require('../src/matters').create({ title: 'Errlabel canary matter' }).id
  perms = require('../src/permissions')
  llm = require('../src/llm')
  judge = require('../src/judge')
  local = require('../src/providers/local')
  embeddings = require('../src/embeddings')
  runAction = require('../src/agent').runAction
  Document = require('../src/doc').Document
})
test.after(() => { model.close(); fs.rmSync(DATA, { recursive: true, force: true }) })
test.beforeEach(() => {
  mode = 'ok'
  canary = CANARY
  replies.length = 0
  requests.length = 0
  chatCount = 0
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({}))
})

/** Capture console output for the duration of fn; always restores. */
async function captured(fn) {
  const cap = { warn: [], error: [], log: [] }
  const ow = console.warn, oe = console.error, ol = console.log
  console.warn = (...a) => cap.warn.push(a.map((x) => String(x)).join(' '))
  console.error = (...a) => cap.error.push(a.map((x) => String(x)).join(' '))
  console.log = (...a) => cap.log.push(a.map((x) => String(x)).join(' '))
  try { return { out: await fn(), cap } } finally { console.warn = ow; console.error = oe; console.log = ol }
}

const allLines = (cap) => [...cap.warn, ...cap.error, ...cap.log]
function assertNoCanary(cap) {
  for (const l of allLines(cap)) assert.ok(!l.includes(CANARY), `canary reached the console: ${l}`)
}
function assertWarnHas(cap, ...needles) {
  assert.ok(
    cap.warn.some((l) => needles.every((n) => l.includes(n))),
    `expected a warn containing ${JSON.stringify(needles)}; warns:\n${cap.warn.join('\n')}`,
  )
}
const within = (p, ms = 60000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))])

function agentCtx() {
  return {
    doc: new Document('Lease agreement. Rent EUR 1250 monthly. The supplier shall be liable for all damages.', 'd70'),
    memory: null, session: null, summary: () => '',
    embeddings: require('../src/embeddings'),
    search: require('../src/search'),
  }
}
async function runAgent(ask) {
  const events = []
  const sess = { ask: (e) => { events.push(e); if (e.type === 'permission') setImmediate(() => perms.answer(e.id, 'once')) }, allow: [] }
  let error = null
  try {
    await within(perms.session(sess, () => policy.withMatter(matterId, () => runAction(agentCtx(), ask, (e) => events.push(e), {}))), 90000)
  } catch (e) { error = e }
  return { events, error }
}

test('errLabel: status wins as HTTP nnn, then code, then name, then Error', () => {
  const { errLabel } = require('../src/providers/common')
  assert.strictEqual(typeof errLabel, 'function')
  const withStatus = new Error('HTTP 500: secret body'); withStatus.status = 500; withStatus.code = 'E_X'
  assert.strictEqual(errLabel(withStatus), 'HTTP 500')
  const withCode = new Error('dial exploded'); withCode.code = 'ECONNREFUSED'
  assert.strictEqual(errLabel(withCode), 'ECONNREFUSED')
  assert.strictEqual(errLabel(new TypeError('nope')), 'TypeError')
  assert.strictEqual(errLabel(new Error('plain')), 'Error')
  const emptyStatus = new Error('x'); emptyStatus.status = ''; emptyStatus.code = ''
  assert.strictEqual(errLabel(emptyStatus), 'Error')
  const zeroStatus = new Error('x'); zeroStatus.status = 0; zeroStatus.name = 'Weird'
  assert.strictEqual(errLabel(zeroStatus), 'Weird')
  assert.strictEqual(errLabel(undefined), 'Error')
  assert.strictEqual(errLabel('boom'), 'Error')
})

test('llm routed-retry warn: label + fallthrough to candidate 2, canary never logged', async () => {
  mode = 'llm-retry'
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ routes: { roles: { plan: ['openai:model-a', 'openai:model-b'] } } }))
  const { out, cap } = await captured(() =>
    policy.withMatter(matterId, () => llm.chat([{ role: 'user', content: 'Say ok.' }], { role: 'plan', phase: 'planning' })))
  assert.ok(String(out).includes('ok-b'), `retry fell through to model-b: ${out}`)
  assert.deepStrictEqual(requests, ['model-a', 'model-b'])
  assertWarnHas(cap, '[llm]', 'HTTP 500')
  assertNoCanary(cap)
})

test('judge checkAnswer warn: HTTP 500 label, unavailable degrade, no canary', async () => {
  mode = 'all-500'
  const { out, cap } = await captured(() =>
    policy.withMatter(matterId, () => judge.checkAnswer({ question: 'What is the rent?', answer: 'The rent is EUR 1250.', evidence: [] })))
  assert.strictEqual(out.unavailable, true)
  assertWarnHas(cap, '[judge] answer check failed:', 'HTTP 500')
  assertNoCanary(cap)
})

test('judge suggestions warn: HTTP 500 label, keep-and-flag degrade, no canary', async () => {
  mode = 'all-500'
  const { out, cap } = await captured(() =>
    policy.withMatter(matterId, () => judge.judgeSuggestions({}, [{ anchor: { text: 'The supplier shall be liable.' } }], 'The supplier shall be liable for all damages.')))
  assert.strictEqual(out[0].status, 'verified')
  assertWarnHas(cap, '[judge] failed:', 'HTTP 500')
  assertNoCanary(cap)
})

test('judge benign control: valid 200 judge reply logs no judge warn', async () => {
  mode = 'judge-ctrl'
  const { out, cap } = await captured(() =>
    policy.withMatter(matterId, () => judge.checkAnswer({ question: 'What is the rent?', answer: 'The rent is EUR 1250.', evidence: [] })))
  assert.strictEqual(out.ok, true)
  assert.ok(cap.warn.every((l) => !l.includes('[judge]')), `warns:\n${cap.warn.join('\n')}`)
})

test('local primary warn: HTTP 500 label, error carries .status, no canary', async () => {
  mode = 'local-surface'
  let err = null
  const { cap } = await captured(async () => {
    try { await within(local.chat([{ role: 'user', content: 'hi' }], {})) } catch (e) { err = e }
  })
  assert.ok(err, 'chat rejected')
  assert.strictEqual(err.status, 500)
  assertWarnHas(cap, '[llm] primary', 'failed (HTTP 500)')
  assertNoCanary(cap)
})

test('embeddings backend warns: HTTP 500 label, thrown error carries .status, no canary', async () => {
  mode = 'embeddings-500'
  let err = null
  const { cap } = await captured(async () => {
    try { await within(embeddings.embedQueries(['liability limits']), 90000) } catch (e) { err = e }
  })
  assert.ok(err, 'embedQueries threw')
  assert.strictEqual(err.status, 500)
  assertWarnHas(cap, '[embeddings]', 'HTTP 500')
  assertNoCanary(cap)
})

test('agent hop warn: HTTP 500 label, canary never logged verbatim', async () => {
  mode = 'hop'
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ permissions: { allow: ['read_file'] } }))
  replies.push(JSON.stringify({ tool: 'read_file', args: { path: 'note.md' } }), 'Done — proceeding with what I have.')
  const { cap } = await captured(() => runAgent('Write a note file with the rent amount.'))
  assertWarnHas(cap, '[agent] hop LLM failed:', 'HTTP 500')
  assertNoCanary(cap)
})

test('agent tool-fail warn via search_law embeddings escape: labels at embeddings + dispatch, zero canary in console', async () => {
  mode = 'searchlaw'
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ permissions: { allow: ['search_law'] } }))
  replies.push(
    JSON.stringify({ tool: 'search_law', args: { query: 'liability limits' } }),
    'Done — proceeding with what I have.',
  )
  const { cap } = await captured(() => runAgent('Write a note file with the rent amount.'))
  assertWarnHas(cap, '[embeddings]', 'HTTP 500')
  assertWarnHas(cap, '[agent] tool search_law failed:', 'HTTP 500')
  assertNoCanary(cap)
})
