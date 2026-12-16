"use strict"
/**
 * Entry-point matter context (security follow-up to policy_privileged):
 *
 * policy.check() can only protect a privileged matter when the entry point
 * names it (withMatter). An entry that runs WITHOUT establishing a matter
 * context — judge.js invoked directly, a future caller that forgets to
 * wrap — used to fall back to the DEFAULT rule, so a default allow-list
 * sent privileged content to the cloud. Cloud calls now fail closed when
 * no matter context was established at all. An explicit withMatter(null)
 * (a genuine no-matter entry: quick chat, quick draft) still uses the
 * default rule the user configured.
 *
 *   node --test test/policy_entry_context.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-entryctx-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

let hits = 0
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    hits++
    let content = 'ok'
    try {
      const body = JSON.parse(raw)
      const txt = (body.messages || []).map((m) => String(m.content || '')).join('\n')
      if (txt.includes('Reply with JSON only: {"ok"')) content = '{"ok":true,"problems":[]}'
      else if (txt.includes('Return a JSON array')) content = '[{"status":"verified","note":"ok"}]'
    } catch { /* keep 'ok' */ }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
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
const judge = require('../src/judge')

test.before(() => { policy.setRule(null, { mode: 'allow-list', providers: ['openai'] }) })

test('hasMatterContext distinguishes "explicitly no matter" from "entry never established one"', () => {
  assert.strictEqual(policy.hasMatterContext(), false, 'bare call: no context at all')
  policy.withMatter(null, () => assert.strictEqual(policy.hasMatterContext(), true, 'explicit no-matter entry'))
  policy.withRequest('rid-1', () => assert.strictEqual(policy.hasMatterContext(), false, 'request context alone is not matter context'))
  policy.observeModels(() => {}, () => assert.strictEqual(policy.hasMatterContext(), false, 'observer alone is not matter context'))
})

test('unwrapped llm.chat fails closed: no matter context, no cloud call (default allow-list does not rescue it)', async () => {
  const before = hits
  await assert.rejects(
    llm.chat([{ role: 'user', content: 'privileged contract text' }], { maxTokens: 16 }),
    (err) => err.code === 'POLICY_BLOCKED' && /no matter context/.test(err.message),
  )
  assert.strictEqual(hits, before, 'nothing was sent')
})

test('unwrapped judge entry (checkAnswer) fails closed and reports unavailable', async () => {
  const before = hits
  const v = await judge.checkAnswer({
    question: 'What is the liability cap?',
    answer: 'The cap is EUR 5 million.',
    evidence: [{ tool: 'get_range_text', text: 'The liability cap is EUR 5 million.' }],
  })
  assert.strictEqual(v.unavailable, true)
  assert.strictEqual(hits, before, 'the judge sent nothing to the cloud')
})

test('unwrapped judge entry (judgeSuggestions) fails closed: no request leaves', async () => {
  const before = hits
  const verdicts = await judge.judgeSuggestions(
    { doc: { text: 'Clause 4: liability is capped at EUR 5 million.' } },
    [{ summary: 'The clause caps liability at EUR 5 million.', proposed_text: 'Liability is capped at EUR 5 million.', anchor: { text: 'liability is capped' } }],
    'final text',
  )
  assert.strictEqual(hits, before, 'the judge sent nothing to the cloud')
  assert.ok(verdicts.every((v) => /judge unavailable/.test(v.note)), JSON.stringify(verdicts))
})

test('explicit no-matter context still uses the configured default rule (quick chat/draft flows)', async () => {
  const before = hits
  const out = await policy.withMatter(null, () => llm.chat([{ role: 'user', content: 'hello' }], { maxTokens: 16 }))
  assert.strictEqual(out, 'ok')
  assert.strictEqual(hits, before + 1)
})

test('wrapped ordinary matter + default allow-list still reaches the cloud', async () => {
  const ord = matters.create({ title: 'Ordinary matter' })
  const before = hits
  const out = await policy.withMatter(ord.id, () => llm.chat([{ role: 'user', content: 'hello' }], { maxTokens: 16 }))
  assert.strictEqual(out, 'ok')
  assert.strictEqual(hits, before + 1)
})

test('wrapped privileged matter is still denied by its own rule (PR159 behaviour preserved)', async () => {
  const priv = matters.create({ title: 'Privileged matter', privileged: true })
  const before = hits
  await assert.rejects(
    policy.withMatter(priv.id, () => llm.chat([{ role: 'user', content: 'secret' }], { maxTokens: 16 })),
    (err) => err.code === 'POLICY_BLOCKED',
  )
  assert.strictEqual(hits, before)
})

test('unwrapped local call succeeds: the context gate is cloud-only', async () => {
  const localMod = require('../src/providers/local')
  const settings = require('../src/providers/settings')
  settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
  const orig = localMod.chat
  localMod.chat = async () => 'local ok'
  settings.update({ active: 'local' })
  try {
    assert.strictEqual(await llm.chat([{ role: 'user', content: 'hi' }], { maxTokens: 16 }), 'local ok')
  } finally {
    localMod.chat = orig
    settings.update({ active: 'openai' })
  }
})

test('entry self-wrap never overrides an established caller context', async () => {
  const ord = matters.create({ title: 'Outer ordinary matter (guard test)' })
  const priv = matters.create({ title: 'Inner privileged matter (guard test)', privileged: true })
  const draft = require('../src/draft')
  const before = hits
  // Caller established the ordinary context; create() names a privileged
  // matter. The guard must not override: the call is judged by the caller's
  // context (default allow-list) and reaches the fake cloud exactly once.
  const d = await policy.withMatter(ord.id, () => draft.create({ matterId: priv.id, instruction: 'write a short memo' }))
  assert.ok(d.id)
  assert.strictEqual(hits, before + 1)
})

test('judge inside an established privileged context is denied by the matter rule, not the context gate', async () => {
  const priv = matters.create({ title: 'Privileged judge matter', privileged: true })
  const before = hits
  const v = await policy.withMatter(priv.id, () => judge.checkAnswer({
    question: 'Q?',
    answer: 'The cap is EUR 5 million.',
    evidence: [{ tool: 'x', text: 'The cap is EUR 5 million.' }],
  }))
  assert.strictEqual(v.unavailable, true)
  assert.strictEqual(hits, before)
})
