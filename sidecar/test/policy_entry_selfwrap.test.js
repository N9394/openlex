"use strict"
/**
 * Entry self-wrap consistency (4af48 residual, item 2):
 *
 * PR163 made grid/workflows/draft establish their own matter context when
 * the caller forgot to wrap (`if (!hasMatterContext()) withMatter(...)`),
 * so a direct call is judged by its own matter's rule instead of failing
 * closed in llm.prepare() — or, before the gate existed, falling back to
 * the default rule. This file pins the same contract for the remaining
 * matter-knowing entries: panel.run, plan.propose/run, analysis.runAnalyse,
 * investigate.investigateOne, diligence.reviewOne and
 * workflows_docs.runTranslate/runCompare.
 *
 *   node --test test/policy_entry_selfwrap.test.js
 *
 * Contract under test (default rule allows the fake cloud provider):
 *  - unwrapped + ordinary matter  -> the entry establishes context, the
 *    cloud call happens (fake hits increase);
 *  - unwrapped + privileged matter -> blocked by the matter's own rule,
 *    zero bytes leave;
 *  - established caller context is never overridden (guard pattern).
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-selfwrap-'))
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

let decideHits = 0
const decideFake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    decideHits++
    const body = JSON.parse(raw)
    const answers = {}
    for (const [id, q] of Object.entries(body.questions || {})) {
      if (q.type === 'noul') answers[id] = { type: 'noul', noul: /tax/i.test(body.state || '') ? 0.88 : 0.05 }
      else if (q.type === 'choice') {
        const keys = Object.keys(q.criteria || {})
        const choice = keys.includes('none') ? 'none' : keys[0]
        answers[id] = { type: 'choice', choice, confidence: 0.9, probabilities: Object.fromEntries(keys.map((k) => [k, k === choice ? 0.9 : 0.05])) }
      } else answers[id] = { type: q.type, score: 1 }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ model: body.model, answers }))
  })
})

/** Point a non-local decide config (https://decide.example.test) at the fake, counting fetches. */
let fetchCalls = 0
const realFetch = global.fetch
function stubDecideFetch() {
  fetchCalls = 0
  global.fetch = (url, opts) => (String(url).startsWith('https://decide.example.test')
    ? (fetchCalls++, realFetch(String(url).replace('https://decide.example.test', `http://127.0.0.1:${decideFake.address().port}`), opts))
    : realFetch(url, opts))
}
function unstubFetch() { global.fetch = realFetch }

let policy, matters, ord, priv, docA, docB
test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  await new Promise((r) => decideFake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'openai' })
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  matters = require('../src/matters')
  ord = matters.create({ title: 'Ordinary matter (selfwrap)' })
  priv = matters.create({ title: 'Privileged matter (selfwrap)', privileged: true })
  const dir = path.join(DATA, 'workspace', 'docs')
  fs.mkdirSync(dir, { recursive: true })
  docA = path.join(dir, 'a.txt')
  docB = path.join(dir, 'b.txt')
  fs.writeFileSync(docA, 'Clause one. The fee is EUR 100.\n\nClause two. Austrian law applies.')
  fs.writeFileSync(docB, 'Clause one. The fee is EUR 200.\n\nClause two. Austrian law applies.')
  require('../src/library').addFolder(dir, ord.id)
  require('../src/library').addFolder(dir, priv.id)
})
test.after(() => { fake.close(); decideFake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

/** Run fn, returning any error instead of throwing (entries handle model errors differently). */
async function attempt(fn) {
  try { await fn(); return null } catch (err) { return err }
}

test('workflows_docs.runCompare unwrapped: ordinary matter establishes context and reaches the model', async () => {
  const wfd = require('../src/workflows_docs')
  const before = hits
  const err = await attempt(() => wfd.runCompare({ matterId: ord.id, fileA: docA, fileB: docB }))
  assert.ok(hits > before, `rating call reached the fake cloud (err: ${err && err.message})`)
})

test('workflows_docs.runCompare unwrapped: privileged matter is blocked by its own rule, zero bytes', async () => {
  const wfd = require('../src/workflows_docs')
  const before = hits
  await attempt(() => wfd.runCompare({ matterId: priv.id, fileA: docA, fileB: docB }))
  assert.strictEqual(hits, before, 'nothing was sent for the privileged matter')
})

test('analysis.runAnalyse unwrapped: ordinary matter reaches the model', async () => {
  const an = require('../src/analysis')
  an.setLawSources({ local: async () => [], web: async () => [] })
  const before = hits
  await attempt(() => an.runAnalyse({ matterId: ord.id, files: [docA] }))
  assert.ok(hits > before, 'analysis call reached the fake cloud')
})

test('analysis.runAnalyse unwrapped: privileged matter sends nothing', async () => {
  const an = require('../src/analysis')
  const before = hits
  await attempt(() => an.runAnalyse({ matterId: priv.id, files: [docA] }))
  assert.strictEqual(hits, before)
})

test('investigate.investigateOne unwrapped: ordinary reaches the model, privileged sends nothing', async () => {
  const inv = require('../src/investigate')
  const q = { question: 'Which risks does this contract contain?' }
  let before = hits
  await attempt(() => inv.investigateOne({ matterId: ord.id, file: docA, name: 'a.txt', options: q }))
  assert.ok(hits > before, 'investigate call reached the fake cloud')
  before = hits
  await attempt(() => inv.investigateOne({ matterId: priv.id, file: docA, name: 'a.txt', options: q }))
  assert.strictEqual(hits, before)
})

test('diligence.reviewOne unwrapped: ordinary reaches the model, privileged sends nothing', async () => {
  const dil = require('../src/diligence')
  let before = hits
  await attempt(() => dil.reviewOne({ matterId: ord.id, file: docA, name: 'a.txt' }))
  assert.ok(hits > before, 'diligence call reached the fake cloud')
  before = hits
  await attempt(() => dil.reviewOne({ matterId: priv.id, file: docA, name: 'a.txt' }))
  assert.strictEqual(hits, before)
})

test('plan.run unwrapped (research step, which calls the llm directly): ordinary plan matter reaches the model', async () => {
  // A research step goes through the agent loop (llm.chat), not through a
  // self-wrapped entry, so this isolates plan.run's own guard. (A translate
  // step would also pass via runTranslate's guard.)
  const plan = require('../src/plan')
  const pl = {
    id: 'p_selfwrap1', matterId: ord.id, goal: 't', status: 'approved', createdAt: new Date().toISOString(),
    steps: [{ id: 's1', kind: 'research', title: 'research', args: { question: 'What applies?' }, dependsOn: [], status: 'pending' }],
    notes: [], documents: [docA],
  }
  const planDir = path.join(DATA, 'plans')
  fs.mkdirSync(planDir, { recursive: true })
  fs.writeFileSync(path.join(planDir, 'p_selfwrap1.json'), JSON.stringify(pl))
  const before = hits
  await attempt(() => plan.run('p_selfwrap1', {}))
  assert.ok(hits > before, 'plan research step reached the fake cloud')
})

test('plan.propose unwrapped: ordinary reaches the model, privileged sends nothing', async () => {
  const plan = require('../src/plan')
  let before = hits
  await attempt(() => plan.propose({ goal: 'Review the contract', matterId: ord.id, documents: [docA] }))
  assert.ok(hits > before, 'planning call reached the fake cloud')
  before = hits
  await attempt(() => plan.propose({ goal: 'Review the contract', matterId: priv.id, documents: [docA] }))
  assert.strictEqual(hits, before)
})

test('workflows_docs.runTranslate unwrapped: ordinary reaches the model, privileged sends nothing', async () => {
  const wfd = require('../src/workflows_docs')
  let before = hits
  await attempt(() => wfd.runTranslate({ matterId: ord.id, file: docA, target: 'en' }))
  assert.ok(hits > before, 'translation call reached the fake cloud')
  before = hits
  await attempt(() => wfd.runTranslate({ matterId: priv.id, file: docA, target: 'en' }))
  assert.strictEqual(hits, before)
})

test('investigate.finish unwrapped: ordinary job matter reaches the model, privileged sends nothing', async () => {
  const inv = require('../src/investigate')
  const resultId = 'ivd_0123456789abcdef'
  fs.mkdirSync(path.join(inv.DIR, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(inv.DIR, 'docs', `${resultId}.json`), JSON.stringify({
    id: resultId, name: 'a.txt', file: docA, language: 'en', relevant: true, summary: 'A lease.',
    findings: [{ id: 'F1', level: 'high', kind: 'risk', title: 'Term', detail: 'No end date.', quote: 'Clause two. Austrian law applies.', location: { text: 'Clause two' } }],
    stats: { verified: 1, dropped: 0, lawSearches: 0 }, pages: 1, scan: null, readMode: 'full', attachmentId: null,
  }))
  const job = (matterId) => ({ id: 'batch_inv1', matterId, options: { question: 'What applies?' }, files: [{ name: 'a.txt', status: 'done', resultId }] })
  let before = hits
  await attempt(() => inv.finish(job(ord.id), undefined))
  assert.ok(hits > before, 'investigation comparison reached the fake cloud')
  before = hits
  await attempt(() => inv.finish(job(priv.id), undefined))
  assert.strictEqual(hits, before, 'privileged investigation sent nothing')
})

test('diligence.finish unwrapped: ordinary job matter reaches the model, privileged sends nothing', async () => {
  const dil = require('../src/diligence')
  const resultId = 'ddd_0123456789abcdef'
  fs.mkdirSync(path.join(dil.DIR, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(dil.DIR, 'docs', `${resultId}.json`), JSON.stringify({
    id: resultId, name: 'a.txt', docType: 'contract', summary: 'A contract.',
    flags: [{ tier: 'standard', category: 'legal', title: 'X', why: 'Y', action: 'Z', quote: 'q', location: '' }],
    row: {}, stats: {}, pages: 1,
  }))
  const job = (matterId) => ({ id: 'batch_dd1', matterId, options: { perspective: 'buyer', dealType: 'share_purchase' }, files: [{ name: 'a.txt', status: 'done', resultId }] })
  let before = hits
  await attempt(() => dil.finish(job(ord.id), undefined))
  assert.ok(hits > before, 'diligence summary reached the fake cloud')
  before = hits
  await attempt(() => dil.finish(job(priv.id), undefined))
  assert.strictEqual(hits, before, 'privileged diligence sent nothing')
})

test('hooks decide path: event matterId wraps — ordinary reaches the decider, privileged is blocked by its own rule', async () => {
  const decide = require('../src/decide')
  const hooks = require('../src/hooks')
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({
    hooks: { before_answer: [{ type: 'decide', question: 'Does this give tax advice?', threshold: 0.5, action: 'warn', message: 'Tax advice: route to the tax team.', onError: 'deny' }] },
  }))
  decide.saveConfig({ url: 'https://decide.example.test', model: 'jev-latest' })
  policy.setRule(null, { mode: 'allow-list', providers: ['decide'] })
  stubDecideFetch()
  try {
    const ok = await hooks.run('before_answer', { text: 'You can deduct the tax on…', matterId: ord.id })
    assert.deepStrictEqual(ok.warnings, ['Tax advice: route to the tax team.'])
    assert.strictEqual(fetchCalls, 1, 'ordinary event reached the decider')
    const blocked = await hooks.run('before_answer', { text: 'You can deduct the tax on…', matterId: priv.id })
    assert.strictEqual(fetchCalls, 1, 'privileged event sent nothing')
    assert.strictEqual(blocked.decision, 'deny')
    assert.match(blocked.reason, /privileged/, 'blocked by the matter rule the wrap established, not the no-context gate')
  } finally {
    unstubFetch()
    decide.saveConfig(null)
    policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
    try { fs.rmSync(path.join(DATA, 'openlex.json')) } catch { /* already gone */ }
  }
})

test('skills.suggest unwrapped: remote-only decider is never consulted (PR314 residual b), falls back to keywords', async () => {
  const decide = require('../src/decide')
  const skills = require('../src/skills')
  // Remote decider configured, no local backend — the typed query must not reach it
  // (no matter context to redact against; owner decision 2026-12-16).
  decide.saveConfig({ url: 'https://decide.example.test', model: 'jev-latest' })
  policy.setRule(null, { mode: 'allow-list', providers: ['openai', 'decide'] })
  stubDecideFetch()
  try {
    const before = decideHits
    const r = await skills.suggest('zzqq unrelated words')
    assert.strictEqual(fetchCalls, 0, 'remote decider must not receive the typed query (no local backend)')
    assert.strictEqual(decideHits, before)
    assert.strictEqual(r, null, 'no keyword match — falls back to no suggestion')
  } finally {
    unstubFetch()
    decide.saveConfig(null)
    policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  }
})

test('panel.run unwrapped: ordinary matter reaches the model, privileged sends nothing', async () => {
  // Note: the privileged half is doubly guarded — panel placement() already
  // refuses cloud members for a privileged matter before any turn — so the
  // ordinary half below is the one that pins run()'s own guard.
  const panel = require('../src/panel')
  const spec = { mode: 'parallel', question: 'What applies?', rounds: 1, agents: [{ name: 'researcher' }, { name: 'devils-advocate' }] }
  let before = hits
  await attempt(() => panel.run({ ...spec, matterId: ord.id }))
  assert.ok(hits > before, 'panel call reached the fake cloud')
  before = hits
  await attempt(() => panel.run({ ...spec, matterId: priv.id }))
  assert.strictEqual(hits, before)
})
