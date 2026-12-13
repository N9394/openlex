"use strict"
/**
 * Token-efficiency regressions (benchmarks/tokens/run.js):
 *   - the judge payload sends the aggregate document passage once — a
 *     suggestion without its own resolved clause must not re-bill it;
 *   - both judge system prompts carry the cache mark, so prompt-caching
 *     providers receive a cacheable stable prefix;
 *   - the spend meter surfaces cache read/write tokens without changing
 *     the priced in/out token counts; cache tokens are priced only when
 *     the price entry carries explicit cacheRead/cacheWrite rates;
 *   - prompts.build marks the stable prefix cacheable;
 *   - the matter-review checklist rides in the marked system prefix, not
 *     the per-part user turn;
 *   - the Word clause prompt carries the clause text by section/paragraph
 *     reference (the full document is no longer re-sent per clause);
 *   - the CI token gate (check-gate.js) fails beyond its named limit.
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

test('prompts.build: stable prefix is marked cacheable, mark stripped for plain providers', () => {
  const prompts = require('../src/prompts')
  const { text } = prompts.build({ phase: 'planning', message: 'Summarise this contract', model: 'notes', profile: 'skill' })
  assert.ok(text.includes(CACHE_MARK), 'cache mark present after the stable parts')
  const norm = normalizeMessages([{ role: 'system', content: text }, { role: 'user', content: 'hi' }])
  assert.ok(norm.systemBlocks[0].cache, 'first system block is the cacheable stable prefix')
  assert.match(norm.systemBlocks[0].text, /^You are OpenLex/)
  assert.ok(!norm.system.includes('openlex:cache'), 'plain system text carries no mark')
})

test('matter review prompt: checklist in the marked system prefix, part only in the user turn', () => {
  const wf = require('../src/workflows')
  const msgs = wf.reviewPrompt(wf.DEFAULT_PLAYBOOK, 'lease.txt', 'PART-TEXT-XYZ', 1, 4)
  assert.ok(msgs[0].content.includes('CHECKLIST:\n'), 'checklist rides in the system prompt')
  assert.ok(msgs[0].content.includes(CACHE_MARK), 'system prompt is cache-marked')
  assert.match(msgs[0].content, /- termination: Can a party terminate/)
  assert.ok(msgs[1].content.includes('PART-TEXT-XYZ'), 'the part text is in the user turn')
  assert.ok(!msgs[1].content.includes('- termination:'), 'checklist items are not repeated in the user turn')
  assert.match(msgs[1].content, /checklist above \(by check id\)/)
  assert.match(msgs[1].content, /part 2 of 4/)
})

test('word clause prompt: clause text by section + paragraph offset, tools named for other sections', () => {
  const review = require('../src/review')
  const p = review.clausePrompt({
    section: { index: 3, heading: '4. Liability', paraStart: 12, paraCount: 2, text: 'The supplier shall be liable without limitation.' },
    position: 3, total: 18, opts: review.options({}), checks: [],
  })
  assert.match(p, /CLAUSE TEXT \(section 3, paragraph 12 \(2 paragraphs\)\):/)
  assert.match(p, /The supplier shall be liable without limitation\./)
  assert.match(p, /get_range_text by index only if this clause refers to them/)
  const bare = review.clausePrompt({ section: { index: 0, heading: '' }, opts: review.options({}) })
  assert.ok(!bare.includes('CLAUSE TEXT'), 'no text block when the section carries no text (map entries)')
})

test('spend: cache tokens priced with explicit rates (Anthropic shape, input excludes cache)', () => {
  // Built-in claude-sonnet-5 entry: in $2, cacheRead $0.2, cacheWrite $2.5 per MTok; usdToEur 0.86.
  const cost = spend.record({
    provider: 'anthropic', model: 'claude-sonnet-5-5',
    usage: { input_tokens: 100000, output_tokens: 0, cache_read_input_tokens: 50000, cache_creation_input_tokens: 10000 },
  })
  const expectedUsd = (100000 * 2 + 50000 * 0.2 + 10000 * 2.5) / 1e6
  assert.ok(Math.abs(cost - expectedUsd * 0.86) < 1e-9, `${cost} ≈ ${expectedUsd * 0.86}`)
  const row = spend.status().byModel.find((x) => x.model === 'claude-sonnet-5-5' && x.provider === 'anthropic')
  assert.strictEqual(row.cachePriced, true)
  assert.ok(Math.abs(row.cacheCost - (50000 * 0.2 + 10000 * 2.5) / 1e6 * 0.86) < 1e-9)
})

test('spend: no cache rates in the price entry → tokens only, cost math unchanged', () => {
  const before = spend.status().byModel.find((x) => x.model === 'claude-bench-cache')
  const cost = spend.record({
    provider: 'anthropic', model: 'claude-bench-cache',
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 },
  })
  // Default entry (in $3 / out $15, usdToEur 0.86): cache tokens add nothing.
  assert.ok(Math.abs(cost - (1000 * 3 + 100 * 15) / 1e6 * 0.86) < 1e-9, `${cost} priced on plain in/out only`)
  const after = spend.status().byModel.find((x) => x.model === 'claude-bench-cache')
  assert.ok(!after.cachePriced, 'not cache-priced without rates')
  assert.ok(after.cacheReadTokens >= before.cacheReadTokens + 400, 'cache tokens still tallied')
})

test('spend: OpenAI-shape cached tokens sit inside prompt_tokens and are moved out of full-price input', () => {
  fs.writeFileSync(path.join(DATA, 'prices.json'), JSON.stringify({
    models: [{ match: '^cachetest-openai', in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5, currency: 'USD' }],
  }))
  const cost = spend.record({
    provider: 'openai', model: 'cachetest-openai',
    usage: { prompt_tokens: 100000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 40000 } },
  })
  const expectedUsd = (60000 * 2 + 40000 * 0.2) / 1e6
  assert.ok(Math.abs(cost - expectedUsd * 0.86) < 1e-9, `${cost} ≈ ${expectedUsd * 0.86}`)
  const row = spend.status().byModel.find((x) => x.model === 'cachetest-openai')
  assert.strictEqual(row.cachePriced, true)
  assert.strictEqual(row.cacheReadTokens, 40000)
})

test('token gate: passes inside the limit, fails beyond it and on stage errors', () => {
  const gate = require('../../benchmarks/tokens/check-gate')
  const baseline = { profile: 'frontier', stages: { a: 1000, b: 100 } }
  const ok = gate.compare(baseline, { profiles: { frontier: { stages: { a: { promptTokens: 1040 }, b: { promptTokens: 140 } } } } })
  assert.deepStrictEqual(ok.failures, [], 'within max(+2%, 50-token floor): a ≤ 1050, b ≤ 150')
  const bad = gate.compare(baseline, { profiles: { frontier: { stages: { a: { promptTokens: 1060 }, b: { promptTokens: 140 } } } } })
  assert.strictEqual(bad.failures.length, 1)
  assert.match(bad.failures[0], /REGRESSION/)
  const err = gate.compare(baseline, { profiles: { frontier: { stages: { a: { promptTokens: 900, error: 'boom' }, b: { promptTokens: 100 } } } } })
  assert.strictEqual(err.failures.length, 1)
  assert.match(err.failures[0], /errored/)
  const missing = gate.compare(baseline, { profiles: { frontier: { stages: { a: { promptTokens: 1000 } } } } })
  assert.match(missing.failures[0], /missing/)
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
