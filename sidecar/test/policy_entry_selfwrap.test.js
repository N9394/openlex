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

let policy, matters, ord, priv, docA, docB
test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'openai' })
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  matters = require('../src/matters')
  ord = matters.create({ title: 'Ordinary matter (selfwrap)' })
  priv = matters.create({ title: 'Privileged matter (selfwrap)', privileged: true })
  const dir = path.join(DATA, 'docs')
  fs.mkdirSync(dir, { recursive: true })
  docA = path.join(dir, 'a.txt')
  docB = path.join(dir, 'b.txt')
  fs.writeFileSync(docA, 'Clause one. The fee is EUR 100.\n\nClause two. Austrian law applies.')
  fs.writeFileSync(docB, 'Clause one. The fee is EUR 200.\n\nClause two. Austrian law applies.')
  require('../src/library').addFolder(dir, ord.id)
  require('../src/library').addFolder(dir, priv.id)
})
test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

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
