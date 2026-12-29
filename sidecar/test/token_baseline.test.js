"use strict"
/**
 * Token baseline harness slice A (spec v1, 2026-12-17).
 * Hooks llm.cloudCall() via token_recorder; records prompt/completion tokens
 * per workflow/profile using a fake OpenAI-compatible model (localhost only).
 *
 *   node --test test/token_baseline.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-token-baseline-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

const requests = []
const replies = []
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    requests.push({ url: req.url, body })
    const next = replies.length ? replies.shift() : { content: '{"ok":true}', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // emit content then final usage chunk
      if (next.content) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: next.content } }] })}\n\n`)
      }
      const final = { choices: [{ delta: {}, finish_reason: 'stop' }] }
      if (next.usage) final.usage = next.usage
      res.write(`data: ${JSON.stringify(final)}\n\n`)
      res.write('data: [DONE]\n\n')
      return res.end()
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      choices: [{ message: { content: next.content || '' } }],
      usage: next.usage || null,
    }))
  })
})

let llm, recorder, policy

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'fake-gpt' } })
  settings.update({ active: 'openai' })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  llm = require('../src/llm')
  recorder = require('../src/token_recorder')
})

test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

test('usage normalization handles OpenAI/Anthropic/Bedrock key names; missing returns null', () => {
  assert.deepStrictEqual(recorder.normalizeUsage({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }), { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, cache_read: 0, cache_write: 0 })
  assert.deepStrictEqual(recorder.normalizeUsage({ input_tokens: 3, output_tokens: 4 }), { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, cache_read: 0, cache_write: 0 })
  assert.deepStrictEqual(recorder.normalizeUsage({ promptTokenCount: 5, candidatesTokenCount: 6 }), { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11, cache_read: 0, cache_write: 0 })
  assert.strictEqual(recorder.normalizeUsage(null), null)
  assert.strictEqual(recorder.normalizeUsage({}), null)
})

test('recorder captures cloudCall usage row (analyse workflow context)', async () => {
  requests.length = 0
  replies.length = 0
  replies.push({ content: 'Analysis answer.', usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } })
  recorder.start({ strict: true })
  const out = await recorder.withWorkflow({ workflow: 'analyse', profile: 'default' }, async () => {
    return policy.withMatter('test-matter', () => llm.chat([{ role: 'user', content: 'Analyse this contract.' }], { phase: 'analyzing' }))
  })
  const session = recorder.stop()
  assert.strictEqual(out, 'Analysis answer.')
  assert.strictEqual(session.rows.length, 1)
  const row = session.rows[0]
  assert.strictEqual(row.workflow, 'analyse')
  assert.strictEqual(row.profile, 'default')
  assert.strictEqual(row.provider, 'openai')
  assert.strictEqual(row.model, 'fake-gpt')
  assert.strictEqual(row.prompt_tokens, 120)
  assert.strictEqual(row.completion_tokens, 30)
  assert.strictEqual(row.total_tokens, 150)
  assert.strictEqual(row.estimated, false)
  assert.strictEqual(row.phase, 'analyzing')
  assert.strictEqual(row.local, false)
  assert.ok(typeof row.ms === 'number')
})

test('recorder captures review workflow context with different usage', async () => {
  requests.length = 0
  replies.length = 0
  replies.push({ content: '{"issues":[]}', usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 } })
  recorder.start({ strict: true })
  const out = await recorder.withWorkflow({ workflow: 'review', profile: 'default' }, async () => {
    return policy.withMatter('test-matter', () => llm.chat([{ role: 'user', content: 'Review this document.' }], { phase: 'reviewing' }))
  })
  const session = recorder.stop()
  assert.match(out, /issues/)
  assert.strictEqual(session.rows.length, 1)
  const row = session.rows[0]
  assert.strictEqual(row.workflow, 'review')
  assert.strictEqual(row.prompt_tokens, 200)
  assert.strictEqual(row.completion_tokens, 80)
  assert.strictEqual(row.total_tokens, 280)
  assert.strictEqual(row.estimated, false)
})

test('strict mode fails closed on missing usage', async () => {
  requests.length = 0
  replies.length = 0
  replies.push({ content: 'no usage here', usage: null })
  recorder.start({ strict: true })
  await assert.rejects(
    () => recorder.withWorkflow({ workflow: 'analyse', profile: 'default' }, async () => {
      return policy.withMatter('test-matter', () => llm.chat([{ role: 'user', content: 'x' }], { phase: 'analyzing' }))
    }),
    (err) => err && err.code === 'TOKEN_USAGE_MISSING'
  )
  recorder.stop()
})

test('JSON and CSV output schema are deterministic for recorded rows', async () => {
  requests.length = 0
  replies.length = 0
  replies.push({ content: 'A1', usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } })
  replies.push({ content: 'A2', usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })
  recorder.start({ strict: true })
  await recorder.withWorkflow({ workflow: 'analyse', profile: 'default' }, async () => {
    await policy.withMatter('test-matter', async () => {
      await llm.chat([{ role: 'user', content: 'step 1' }], { phase: 'planning' })
      await llm.chat([{ role: 'user', content: 'step 2' }], { phase: 'analyzing' })
    })
  })
  const session = recorder.stop()

  const json = recorder.toJSON({ workflow: 'analyse', profile: 'default', model: 'fake-gpt', pinned_commit: '68327c36e950', runs: [{
    workflow: 'analyse', profile: 'default', model: 'fake-gpt',
    calls: session.rows.map(({ ts, matterId, route_reason, ...r }) => r),
    totals: recorder.summarize(session.rows),
  }] })
  assert.strictEqual(json.schema_version, 1)
  assert.strictEqual(json.mode, 'fake-model-offline')
  assert.strictEqual(json.runs[0].totals.calls, 2)
  assert.strictEqual(json.runs[0].totals.prompt_tokens, 150)
  assert.strictEqual(json.runs[0].totals.completion_tokens, 50)
  assert.strictEqual(json.runs[0].totals.total_tokens, 200)
  assert.strictEqual(json.runs[0].totals.estimated_calls, 0)

  const csv = recorder.toCSV(session.rows)
  const lines = csv.trim().split('\n')
  assert.strictEqual(lines[0], 'workflow,profile,provider,model,local,call_index,kind,phase,role,prompt_tokens,completion_tokens,total_tokens,estimated,ms')
  assert.strictEqual(lines.length, 3)
  assert.match(lines[1], /^analyse,default,openai,fake-gpt,false,1,chat,planning,\w+,100,40,140,false,\d+/)
  assert.match(lines[2], /^analyse,default,openai,fake-gpt,false,2,chat,analyzing,\w+,50,10,60,false,\d+/)
})

test('no real provider: all requests went to localhost fake server only', () => {
  assert.ok(requests.length > 0)
  for (const r of requests) {
    assert.ok(String(r.url).startsWith('/v1/'), `unexpected url ${r.url}`)
  }
})
