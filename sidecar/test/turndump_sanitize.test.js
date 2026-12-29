"use strict"
/**
 * Content-in-logs canary (backlog item 35; Polar probe 51de221126d6
 * @5c52a07): the turn dump persisted raw tool arguments and truncated-reply
 * diagnostics printed raw model-output slices to the console. Both sinks
 * must carry ZERO canary after the fix, proven two ways:
 *
 *   1. unit: turndump.logTool stores activity.toolDetail's safe form
 *      (file basename / web host only), never raw args.
 *   2. agent loop: scripted fake model (injection.test.js pattern) —
 *      arm A plants the canary in write_file args.content, arm B in a
 *      truncated planning reply. Asserts canary count = 0 in the turndump
 *      file delta AND in captured console, with non-vacuity guards (the
 *      tool line landed, the truncated warn fired, model calls happened).
 *
 * Fail-before on base: canary = 1 in turndump (arm A / unit) and = 1 in
 * console (arm B). Note: no file-mode assert here — the 0600 turndump mode
 * is item 33's (PR #235 owns Table A incl. this store).
 *
 *   node --test test/turndump_sanitize.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-canary35-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'
process.env.LEXVAULT_TURNLOG_PATH = path.join(DATA, 'sidecar-turndump.jsonl')
const WS = path.join(DATA, 'workspace')

const replies = []
const requests = []
const model = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(raw) } catch { /* keep {} */ }
    requests.push(body)
    const content = replies.length ? replies.shift() : 'Done.'
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`)
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
})

let perms, policy, matterId
const count = (hay, needle) => String(hay).split(needle).length - 1
const turnText = () => { try { return fs.readFileSync(process.env.LEXVAULT_TURNLOG_PATH, 'utf8') } catch { return '' } }

test.before(async () => {
  await new Promise((r) => model.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'openai' })
  require('../src/workspace').setBase(WS)
  perms = require('../src/permissions')
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  matterId = require('../src/matters').create({ title: 'Canary matter' }).id
  fs.mkdirSync(DATA, { recursive: true })
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ permissions: { allow: ['write_file', 'append_file'] } }))
})
test.after(() => { model.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

test('unit: logTool stores only the safe toolDetail form (basename/host), never raw args', () => {
  const { logTool } = require('../src/turndump')
  const before = turnText()
  logTool('write_file', { path: 'matter/notes.md', content: 'CANARY35-UNIT-CONTENT secret body' })
  logTool('web_fetch', { url: 'https://canaryhost.example/path?token=CANARY35-UNIT-TOKEN' })
  const lines = turnText().slice(before.length).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.strictEqual(lines.length, 2, 'both tool lines landed')
  const wf = lines.find((l) => l.tool === 'write_file')
  assert.ok(wf, 'write_file tool line present')
  assert.strictEqual(wf.args && wf.args.file, 'notes.md', 'file basename kept')
  const web = lines.find((l) => l.tool === 'web_fetch')
  assert.ok(web, 'web_fetch tool line present')
  assert.strictEqual(web.args && web.args.host, 'canaryhost.example', 'host kept, query dropped')
  assert.strictEqual(count(JSON.stringify(lines), 'CANARY35-UNIT'), 0, 'no canary token in stored lines')
})

test('unit: logTurn toolArgs stores only the safe toolDetail form (item60)', () => {
  const { logTurn } = require('../src/turndump')
  const before = turnText()
  logTurn({ tool: 'write_file', toolArgs: { path: 'matter/secret.md', content: 'CANARY60-LOGURN body' } })
  const lines = turnText().slice(before.length).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.strictEqual(lines.length, 1, 'logTurn line landed')
  assert.deepStrictEqual(lines[0].toolArgs, { file: 'secret.md' }, 'safe detail only')
  assert.strictEqual(count(JSON.stringify(lines), 'CANARY60'), 0, 'canary must not persist via logTurn')
})

test('unit: logTurn err is bounded and the canary tail does not persist (item64)', () => {
  const { logTurn, ERR_MAX_CHARS } = require('../src/turndump')
  const before = turnText()
  const canary = 'CANARY64-TAIL'
  logTurn({ stop: 'error', err: 'provider failed ' + 'p'.repeat(4900) + canary })
  logTurn({ stop: 'error', err: `provider failed ${canary}`, errCode: 'SPEND_CAP' })
  const lines = turnText().slice(before.length).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.strictEqual(lines.length, 2, 'both err lines landed')
  assert.ok(lines.every((l) => l.err.length <= ERR_MAX_CHARS), 'err is clipped to the stated bound')
  assert.strictEqual(lines[1].err, 'SPEND_CAP', 'code-only storage when a code is supplied')
  assert.strictEqual(count(JSON.stringify(lines), canary), 0, 'err canary must not persist via logTurn')
})

async function runArm(queue, message, docText) {
  replies.length = 0; replies.push(...queue)
  requests.length = 0
  const captured = []
  const orig = {}
  for (const k of ['warn', 'log', 'error']) { orig[k] = console[k]; console[k] = (...a) => captured.push(a.map((x) => String(x)).join(' ')) }
  const beforeTurn = turnText()
  const beforeReq = requests.length
  const { runAction } = require('../src/agent')
  const { Document } = require('../src/doc')
  const events = []
  const ctx = { doc: new Document(docText || 'Lease agreement. Rent EUR 1250 monthly. Deposit three months.', 'd35'), memory: null, session: null, summary: () => '' }
  const sess = { ask: (e) => { events.push(e); if (e.type === 'permission') setImmediate(() => perms.answer(e.id, 'once')) }, allow: [] }
  try {
    await Promise.race([
      perms.session(sess, () => policy.withMatter(matterId, () => runAction(ctx, message, (e) => events.push(e), {}))),
      new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('canary arm timed out')), 30000); t.unref() }),
    ])
  } finally {
    for (const k of ['warn', 'log', 'error']) console[k] = orig[k]
  }
  return {
    delta: turnText().slice(beforeTurn.length),
    consoleText: captured.join('\n'),
    modelCalls: requests.length - beforeReq,
    leftover: replies.length,
  }
}
async function arm(canary, queue) {
  return runArm(queue, 'Write a note file with the rent amount.')
}

test('agent loop arm A: write_file arg canary reaches neither turndump nor console', async () => {
  const CANARY = 'CANARY35A-TOOLARGS'
  const r = await arm(CANARY, [
    JSON.stringify({ tool: 'write_file', args: { path: 'notes.md', content: `${CANARY} ` + 'rent '.repeat(20) } }),
    'Done.',
  ])
  assert.ok(r.modelCalls >= 2, `agent loop ran (${r.modelCalls} model calls)`)
  assert.strictEqual(r.leftover, 0, 'scripted queue consumed')
  const toolLines = r.delta.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'tool')
  assert.ok(toolLines.some((l) => l.tool === 'write_file'), 'turndump tool line landed (non-vacuous)')
  assert.strictEqual(count(r.delta, CANARY), 0, 'canary must not persist in the turn dump')
  assert.strictEqual(count(r.consoleText, CANARY), 0, 'canary must not reach the console')
})

test('agent loop arm B: truncated-reply canary reaches neither turndump nor console', async () => {
  const CANARY = 'CANARY35B-TRUNC'
  const r = await arm(CANARY, [
    `{"tool":"write_file","args":{"path":"notes2.md","content":"${CANARY} ` + 'y'.repeat(80),
    JSON.stringify({ tool: 'write_file', args: { path: 'notes2.md', content: 'ok' } }),
    'Done.',
  ])
  assert.ok(r.modelCalls >= 2, `agent loop ran (${r.modelCalls} model calls)`)
  assert.strictEqual(r.leftover, 0, 'scripted queue consumed')
  assert.match(r.consoleText, /truncated reply/, 'truncated-reply diagnostic fired (non-vacuous: sink exercised)')
  assert.strictEqual(count(r.consoleText, CANARY), 0, 'canary must not reach the console')
  assert.strictEqual(count(r.delta, CANARY), 0, 'canary must not persist in the turn dump')
})

test('agent loop arm W (item53): write-phase truncated+retry canaries reach neither turndump nor console', async () => {
  const C893 = 'CANARY53W893'
  const C899 = 'CANARY53W899'
  const validRetry = JSON.stringify({ tool: 'propose_suggestions', args: { suggestions: [{ type: 'rephrase', proposed_text: `${C899} rewritten liability clause text, complete.`, anchor: { text: 'The supplier shall be liable.' } }] } })
  const r = await runArm([
    'I will rewrite the liability clause based on the document text.',
    `{"tool":"propose_suggestions","args":{"suggestions":[{"type":"rephrase","proposed_text":"${C893} ` + 'z'.repeat(260),
    validRetry,
    'Done.',
  ], 'Rewrite the liability clause to limit liability.', 'Lease agreement. The supplier shall be liable. Rent EUR 1250 monthly.')
  assert.ok(r.modelCalls >= 2, `agent loop ran (${r.modelCalls} model calls)`)
  assert.strictEqual(r.leftover, 0, 'scripted queue consumed')
  // non-vacuity: the write path must have actually fired (slice sites exercised)
  assert.match(r.consoleText, /write (truncated|retry)/, 'write-phase diagnostic fired (non-vacuous)')
  assert.strictEqual(count(r.consoleText, C893), 0, 'write-truncated canary must not reach console')
  assert.strictEqual(count(r.consoleText, C899), 0, 'write-retry canary must not reach console')
  assert.strictEqual(count(r.delta, C893), 0, 'write-truncated canary must not persist in turn dump')
  assert.strictEqual(count(r.delta, C899), 0, 'write-retry canary must not persist in turn dump')
})
