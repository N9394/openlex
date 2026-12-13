"use strict"
/**
 * Token-efficiency regressions (benchmarks/tokens/run.js):
 *   - the judge payload sends the aggregate document passage once — a
 *     suggestion without its own resolved clause must not re-bill it;
 *   - both judge system prompts carry the cache mark, so prompt-caching
 *     providers receive a cacheable stable prefix;
 *   - the spend meter surfaces cache read/write tokens without changing
 *     the priced in/out token counts.
 *
 *   node --test test/token_efficiency.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-tokeff-'))
process.env.LEXVAULT_DATA_DIR = DATA

// Same fake-chat pattern as judge_rules.test.js: stub before requiring judge.
const llm = require('../src/llm')
const sent = []
let reply = '{"ok": true, "problems": []}'
llm.chat = async (messages) => { sent.push(messages); return reply }

const judge = require('../src/judge')
const harness = require('../src/harness')
const gowa = require('../src/gowa')
const spend = require('../src/spend')
const { CACHE_MARK, normalizeMessages } = require('../src/providers/common')

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))
test.afterEach(() => { sent.length = 0; reply = '{"ok": true, "problems": []}'; harness.setUserSection('decide', null); gowa._setTestBackend(null) })

const PASSAGE = 'R'.repeat(6000)
const mk = (summary, extra = {}) => ({ summary, severity: 'medium', anchor: { text: 'liable without limitation' }, basis: null, ...extra })

test('judge payload: aggregate passage sent once, resolved clause kept per suggestion', async () => {
  reply = '[{"status":"verified","note":"a"},{"status":"verified","note":"b"},{"status":"drop","note":"c"}]'
  const suggestions = [
    mk('Liability is unlimited.'),
    mk('Third-party damage is included.'),
    mk('One clause resolved.', { clauseText: 'A distinct resolved clause about the deposit.' }),
  ]
  const verdicts = await judge.judgeSuggestions({ doc: { text: 'DOC' }, readSectionText: PASSAGE }, suggestions, 'final')
  assert.strictEqual(verdicts.length, 3, 'verdicts still map 1:1')
  assert.strictEqual(sent.length, 1)
  const payload = JSON.parse(sent[0][1].content)
  assert.ok(payload.document_passage.startsWith(PASSAGE), 'aggregate passage at the top level (anchors join after the read section)')
  assert.ok(!('document_passage' in payload.suggestions[0]), 'unresolved suggestion does not repeat the aggregate')
  assert.ok(!('document_passage' in payload.suggestions[1]), 'unresolved suggestion does not repeat the aggregate')
  assert.strictEqual(payload.suggestions[2].document_passage, 'A distinct resolved clause about the deposit.', 'resolved clause still travels per suggestion')
})

test('judge payload: a clause identical to the aggregate is not repeated either', async () => {
  reply = '[{"status":"verified","note":"a"},{"status":"verified","note":"b"}]'
  const aggregate = 'PASSAGE-TEXT … ANCHORW … ANCHORW'
  const suggestions = [
    mk('Liability is unlimited.', { anchor: { text: 'ANCHORW' } }),
    mk('Same text again.', { anchor: { text: 'ANCHORW' }, clauseText: aggregate }),
  ]
  await judge.judgeSuggestions({ doc: { text: 'DOC' }, readSectionText: 'PASSAGE-TEXT' }, suggestions, 'final')
  const payload = JSON.parse(sent[0][1].content)
  assert.strictEqual(payload.document_passage, aggregate)
  assert.ok(!('document_passage' in payload.suggestions[0]))
  assert.ok(!('document_passage' in payload.suggestions[1]), 'identical clause rides on the top-level copy')
})

test('judge system prompts carry a cacheable prefix', async () => {
  reply = '[{"status":"verified","note":"a"}]'
  await judge.judgeSuggestions({ doc: { text: 'DOC' }, readSectionText: PASSAGE }, [mk('Liability is unlimited.')], 'final')
  const sys = sent[0][0].content
  assert.ok(sys.includes(CACHE_MARK), 'suggestions judge system prompt is marked')
  const norm = normalizeMessages(sent[0])
  assert.ok(norm.systemBlocks[0].cache, 'normalised first system block is cacheable')
  assert.match(norm.systemBlocks[0].text, /^You are a legal proofreader/)

  sent.length = 0
  reply = '{"ok": true, "problems": []}'
  await judge.checkAnswer({
    question: 'Who bears the damage?',
    answer: 'The Tenant bears all damage to the premises.',
    evidence: [{ tool: 'doc', text: 'The Tenant bears all damage to the premises.' }],
  })
  assert.ok(sent[0][0].content.includes(CACHE_MARK), 'answer-check system prompt is marked')
  assert.ok(normalizeMessages(sent[0]).systemBlocks[0].cache, 'answer-check prefix is cacheable')
})

test('spend.tokens surfaces cache tokens per provider shape, in/out unchanged', () => {
  assert.deepStrictEqual(
    spend.tokens({ prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400 } }),
    { in: 1000, out: 100, cacheRead: 400, cacheWrite: 0 },
  )
  assert.deepStrictEqual(
    spend.tokens({ input_tokens: 600, output_tokens: 50, cache_read_input_tokens: 300, cache_creation_input_tokens: 100 }),
    { in: 600, out: 50, cacheRead: 300, cacheWrite: 100 },
  )
  assert.deepStrictEqual(
    spend.tokens({ inputTokens: 600, outputTokens: 50, cacheReadInputTokens: 300, cacheWriteInputTokens: 100 }),
    { in: 600, out: 50, cacheRead: 300, cacheWrite: 100 },
    'Bedrock camelCase shapes',
  )
  assert.deepStrictEqual(
    spend.tokens({ prompt_tokens: 10, completion_tokens: 5 }),
    { in: 10, out: 5, cacheRead: 0, cacheWrite: 0 },
  )
})

test('spend.record accumulates cache tokens per model without touching priced counts', () => {
  spend.record({ provider: 'anthropic', model: 'claude-bench-cache', usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 } })
  spend.record({ provider: 'anthropic', model: 'claude-bench-cache', usage: { input_tokens: 10, output_tokens: 5 } })
  const row = spend.status().byModel.find((x) => x.model === 'claude-bench-cache')
  assert.deepStrictEqual([row.calls, row.inTokens, row.outTokens, row.cacheReadTokens, row.cacheWriteTokens], [2, 1010, 105, 300, 50])
})

test('token bench fake answers the judged branches parseably', () => {
  const bench = require('../../benchmarks/tokens/run.js')
  assert.deepStrictEqual(Object.keys(bench.PROFILES).sort(), ['compact', 'frontier', 'local-small'])
  const judgeBody = {
    messages: [
      { role: 'system', content: 'You are a legal proofreader for OpenLex' },
      { role: 'user', content: JSON.stringify({ document_passage: 'x', suggestions: [{}, {}, {}] }) },
    ],
  }
  assert.strictEqual(JSON.parse(bench.replyFor(judgeBody, {})).length, 3)
  const analyseBody = { messages: [{ role: 'user', content: 'Analyse this document: lease.txt' }] }
  const analyseReply = bench.replyFor(analyseBody, {})
  assert.match(analyseReply, /Unlimited liability of the tenant/)
  const state = {}
  const probeBody = { messages: [{ role: 'system', content: 'Marker: BENCH-RETRY-PROBE' }, { role: 'user', content: 'Return JSON.' }] }
  assert.doesNotMatch(bench.replyFor(probeBody, state), /^\{/)
  assert.strictEqual(bench.replyFor(probeBody, state), '{"ok": true}')
})
