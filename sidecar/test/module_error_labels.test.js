"use strict"
/**
 * Item135: the persisted module error sinks (monitors lastError, plan
 * step.error + onProgress, batch file/job notes, grid cell.error +
 * stats.errors, gowa lastRun.error) store a validated label only —
 * HTTP status / short code token / Error — never the raw err.message,
 * which embeds provider response bodies and absolute paths. Sink-side
 * per module (PR250/PR258/PR262 semantics), thrown errors unchanged.
 * Fail-before measured by Polar c3ef36e39f41: canary=1 in every sink.
 *
 *   node --test test/module_error_labels.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-moderr-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_MONITORS = '0'

const policy = require('../src/policy')
policy.setRule(null, { mode: 'allow-list', providers: ['web'] })
require('../src/workspace').setBase(path.join(DATA, 'workspace'))

const mon = require('../src/monitors')
const batch = require('../src/batch')
const plan = require('../src/plan')
const grid = require('../src/grid')
const gowa = require('../src/gowa')
const wf = require('../src/workflows')
const harness = require('../src/harness')
const fakeGowa = require('./fixtures/fake_gowa')
const { scripted } = require('./fixtures/scripted_gowa')

test.after(() => { try { gowa._setTestBackend(null) } catch {} fs.rmSync(DATA, { recursive: true, force: true }) })

const canaryErr = (tag) => new Error(`HTTP 500: {"detail":"${tag} provider-body-tail"}`)
const codeErr = (code, tag) => { const e = new Error(`boom ${code} ${tag}`); e.code = code; return e }
const read = (p) => fs.readFileSync(p, 'utf8')
const DOC = path.join(DATA, 'workspace', 'doc135.txt')
fs.mkdirSync(path.dirname(DOC), { recursive: true })
fs.writeFileSync(DOC, 'The quoted text here holds the term. Both parties agree.')

// ── monitors ─────────────────────────────────────────────────────────────

test('monitors: canary fetcher throw -> label in return, list() and monitors.json; canary absent', async () => {
  const orig = mon.fetchers.rss
  mon.fetchers.rss = async () => { throw canaryErr('CANARY135M') }
  try {
    const m = mon.create({ title: 'feed135', source: { type: 'rss', url: 'https://example.test/feed' } })
    const r = await mon.check(m.id)
    assert.strictEqual(r.error, 'HTTP 500')
    assert.strictEqual(mon.list().find((x) => x.id === m.id).lastError, 'HTTP 500')
    const text = read(path.join(DATA, 'monitors.json'))
    assert.ok(!text.includes('CANARY135M'), 'canary must not reach monitors.json')
    assert.ok(text.includes('HTTP 500'))
  } finally { mon.fetchers.rss = orig }
})

test('monitors: benign code survives; healthy check clears lastError', async () => {
  const orig = mon.fetchers.rss
  try {
    mon.fetchers.rss = async () => { throw codeErr('ECONNREFUSED', 'CANARY135MC') }
    const m = mon.create({ title: 'feed135b', source: { type: 'rss', url: 'https://example.test/feed2' } })
    const r = await mon.check(m.id)
    assert.strictEqual(r.error, 'ECONNREFUSED')
    assert.ok(!read(path.join(DATA, 'monitors.json')).includes('CANARY135MC'))
    mon.fetchers.rss = async () => []
    const ok = await mon.check(m.id)
    assert.strictEqual(ok.error, undefined)
    assert.strictEqual(mon.list().find((x) => x.id === m.id).lastError, null)
  } finally { mon.fetchers.rss = orig }
})

// ── batch ────────────────────────────────────────────────────────────────

async function batchArm(runner) {
  batch.setRunner(runner)
  const job = await batch.start({ files: [DOC], confirmed: true })
  return batch.settle(job.id)
}
const jobText = (id) => read(path.join(DATA, 'batches', `${id}.json`))

test('batch: canary runner throw -> file note label in get() and on disk, canary absent', async () => {
  const done = await batchArm(async () => { throw canaryErr('CANARY135B') })
  assert.strictEqual(done.files[0].status, 'failed')
  assert.strictEqual(done.files[0].note, 'HTTP 500')
  assert.ok(!jobText(done.id).includes('CANARY135B'), 'canary must not reach the batch file')
})

test('batch: policy-blocked throw -> job note and file note are the code label, canary absent', async () => {
  const done = await batchArm(async () => { throw codeErr('POLICY_BLOCKED', 'CANARY135BP') })
  assert.strictEqual(done.state, 'stopped')
  assert.strictEqual(done.note, 'POLICY_BLOCKED')
  assert.strictEqual(done.files[0].note, 'POLICY_BLOCKED')
  assert.ok(!jobText(done.id).includes('CANARY135BP'))
})

test('batch: benign code survives in the file note; healthy runner completes without a note', async () => {
  const refused = await batchArm(async () => { throw codeErr('ECONNREFUSED', 'CANARY135BC') })
  assert.strictEqual(refused.files[0].note, 'ECONNREFUSED')
  assert.ok(!jobText(refused.id).includes('CANARY135BC'))

  const ok = await batchArm(async () => ({ analyses: [{ id: 'a135', stats: { high: 0, medium: 0, low: 0 } }] }))
  assert.strictEqual(ok.files[0].status, 'done')
  assert.ok(!('note' in ok.files[0]), 'healthy file carries no note')
})

test('batch: unreadable estimate file -> note is the label in the estimate and the persisted job file', async () => {
  const broken = path.join(DATA, 'workspace', 'broken135.docx')
  fs.writeFileSync(broken, 'CANARY135Q not a zip')
  const est = await batch.estimate({ files: [broken] })
  assert.strictEqual(est.files[0].note, 'Error')
  assert.ok(!JSON.stringify(est.files[0]).includes('zip'), 'estimate note carries no raw parse message')
  batch.setRunner(async () => ({ analyses: [{ id: 'a135q', stats: { high: 0, medium: 0, low: 0 } }] }))
  const job = await batch.start({ files: [broken], confirmed: true })
  const done = await batch.settle(job.id)
  assert.strictEqual(done.files[0].note, 'Error')
  assert.ok(!jobText(done.id).includes('CANARY135Q'), 'canary file content must not reach the job file')
  assert.ok(!jobText(done.id).includes('not a zip'), 'raw parse message must not reach the job file')
})

test('batch: finish-arm canary throw -> job note label, canary absent from disk', async () => {
  batch.registerKind('fin135', {
    perDoc: [1, 1],
    one: async () => ({ ok135: true }),
    finish: async () => { throw canaryErr('CANARY135BF') },
  })
  batch.setRunner(null)
  const job = await batch.start({ files: [DOC], confirmed: true, kind: 'fin135' })
  const done = await batch.settle(job.id)
  assert.strictEqual(done.state, 'failed')
  assert.strictEqual(done.note, 'HTTP 500')
  assert.ok(!jobText(done.id).includes('CANARY135BF'))
})

// ── plan ─────────────────────────────────────────────────────────────────

function seedPlan(id) {
  fs.mkdirSync(plan.PLAN_DIR, { recursive: true })
  fs.writeFileSync(path.join(plan.PLAN_DIR, `${id}.json`), JSON.stringify({
    id, matterId: null, title: 'plan135', goal: 'g', status: 'approved',
    createdAt: new Date().toISOString(),
    steps: [{ id: 's1', kind: 'review', title: 'Review', args: {}, status: 'pending', dependsOn: [] }],
  }, null, 1))
  return id
}
const planText = (id) => read(path.join(plan.PLAN_DIR, `${id}.json`))

test('plan: canary step throw -> step.error and onProgress carry the label only, canary absent from file', async () => {
  const orig = wf.runReview
  wf.runReview = async () => { throw canaryErr('CANARY135PL') }
  try {
    const events = []
    const id = seedPlan('plan135canary')
    const p = await plan.run(id, { onProgress: (e) => events.push(e) })
    assert.strictEqual(p.steps[0].status, 'failed')
    assert.strictEqual(p.steps[0].error, 'HTTP 500')
    assert.strictEqual(plan.get(id).steps[0].error, 'HTTP 500')
    const failedEv = events.find((e) => e.status === 'failed')
    assert.strictEqual(failedEv.error, 'HTTP 500')
    assert.ok(!planText(id).includes('CANARY135PL'), 'canary must not reach the plan file')
    assert.ok(!JSON.stringify(events).includes('CANARY135PL'), 'canary must not reach onProgress payloads')
  } finally { wf.runReview = orig }
})

test('plan: benign code survives; healthy step completes with no error field', async () => {
  const orig = wf.runReview
  try {
    wf.runReview = async () => { throw codeErr('ECONNREFUSED', 'CANARY135PLC') }
    const bad = await plan.run(seedPlan('plan135code'))
    assert.strictEqual(bad.steps[0].error, 'ECONNREFUSED')
    assert.ok(!planText('plan135code').includes('CANARY135PLC'))

    wf.runReview = async () => ({ stats: { verified: 2, documents: 1, unverified: 0 }, files: [] })
    const ok = await plan.run(seedPlan('plan135ok'))
    assert.strictEqual(ok.steps[0].status, 'done')
    assert.ok(!('error' in ok.steps[0]), 'healthy step carries no error field')
  } finally { wf.runReview = orig }
})

// ── grid ─────────────────────────────────────────────────────────────────

test('grid: canary askJson throw -> cell.error and stats.errors carry the label only', async () => {
  const orig = wf.askJson
  wf.askJson = async () => { throw canaryErr('CANARY135G') }
  try {
    const g = grid.create({ title: 'grid135', columns: [{ id: 'c1', label: 'C1', prompt: 'Terms?', type: 'text' }], documents: [DOC] })
    const { stats } = await grid.run(g.id)
    const cell = Object.values(grid.get(g.id).cells)[0]
    assert.strictEqual(cell.status, 'error')
    assert.strictEqual(cell.error, 'HTTP 500')
    assert.ok(stats.errors.length > 0 && stats.errors.every((e) => e.includes('HTTP 500')), JSON.stringify(stats.errors))
    assert.ok(!read(path.join(grid.GRID_DIR, `${g.id}.json`)).includes('CANARY135G'), 'canary must not reach the grid file')
    assert.ok(!JSON.stringify(stats).includes('CANARY135G'), 'canary must not reach stats')
  } finally { wf.askJson = orig }
})

test('grid: readDoc throw -> stats.errors entry is the code label, no canary', async () => {
  const orig = wf.readDoc
  wf.readDoc = async () => { throw codeErr('ECONNREFUSED', 'CANARY135GR') }
  try {
    const g = grid.create({ title: 'grid135r', columns: [{ id: 'c1', label: 'C1', prompt: 'Terms?', type: 'text' }], documents: [DOC] })
    const { stats } = await grid.run(g.id)
    assert.ok(stats.errors.length > 0 && stats.errors.every((e) => e.includes('ECONNREFUSED')), JSON.stringify(stats.errors))
    assert.ok(!JSON.stringify(stats).includes('CANARY135GR'))
    assert.ok(!read(path.join(grid.GRID_DIR, `${g.id}.json`)).includes('CANARY135GR'), 'canary must not reach the grid file')
  } finally { wf.readDoc = orig }
})

test('grid: benign code survives in cell.error; healthy answer is an ok cell with no error', async () => {
  const origAsk = wf.askJson
  try {
    wf.askJson = async () => { throw codeErr('ECONNREFUSED', 'CANARY135GC') }
    const bad = grid.create({ title: 'grid135c', columns: [{ id: 'c1', label: 'C1', prompt: 'Terms?', type: 'text' }], documents: [DOC] })
    await grid.run(bad.id)
    assert.strictEqual(Object.values(grid.get(bad.id).cells)[0].error, 'ECONNREFUSED')
    assert.ok(!read(path.join(grid.GRID_DIR, `${bad.id}.json`)).includes('CANARY135GC'))

    wf.askJson = async () => [{ column: 'c1', value: 'yes', quote: 'quoted text', location: '§ 1' }]
    const ok = grid.create({ title: 'grid135ok', columns: [{ id: 'c1', label: 'C1', prompt: 'Terms?', type: 'text' }], documents: [DOC] })
    const { stats } = await grid.run(ok.id)
    const cell = Object.values(grid.get(ok.id).cells)[0]
    assert.strictEqual(cell.status, 'ok')
    assert.ok(!('error' in cell), 'healthy cell carries no error field')
    assert.strictEqual(stats.errors.length, 0)
  } finally { wf.askJson = origAsk }
})

// ── gowa ─────────────────────────────────────────────────────────────────

const gowaQ = { state: 'the contract', questions: { q: { type: 'noul', instructions: 'valid?' } } }

test('gowa: canary backend throw -> lastRun.error is the label; the thrown error itself is unchanged', async () => {
  gowa._setTestBackend(scripted(() => { throw canaryErr('CANARY135W') }))
  try {
    await assert.rejects(gowa.systemOne(gowaQ), (e) => e.message.includes('CANARY135W'))
    const s = gowa.status()
    assert.strictEqual(s.lastRun.ok, false)
    assert.strictEqual(s.lastRun.error, 'HTTP 500')
    assert.ok(!JSON.stringify(s).includes('CANARY135W'), 'canary must not reach status()')
  } finally { gowa._setTestBackend(null) }
})

test('gowa: failed download -> status().error is the label; the thrown error itself is unchanged', async () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-gowa-src135-'))
  fakeGowa.writeFakeModel(src)
  const files = gowa.REQUIRED.map((name) => { const b = fs.readFileSync(path.join(src, name)); return { name, bytes: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex') } })
  const srv = http.createServer((req, res) => {
    const m = req.url.match(/^\/r\/([^/]+)\/(.+)$/)
    let body = fs.readFileSync(path.join(src, decodeURIComponent(m[2])))
    if (m[2] === 'model.onnx') body = Buffer.concat([body.subarray(0, body.length - 1), Buffer.from([0])])
    res.writeHead(200); res.end(body)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    harness.setUserSection('decide', { gowa: { source: { url: `http://127.0.0.1:${srv.address().port}/r/{revision}/{file}`, revision: 'abc123', version: 'v0-test', files } } })
    await assert.rejects(gowa.install(), /checksum/)
    assert.strictEqual(gowa.status().error, 'Error')
    assert.ok(!JSON.stringify(gowa.status()).includes('checksum'), 'raw download failure text must not reach status()')
  } finally {
    srv.close()
    harness.setUserSection('decide', null)
    gowa.remove()
    fs.rmSync(src, { recursive: true, force: true })
  }
})

test('gowa: broken installed config -> status() config-read error is the label', async () => {
  fakeGowa.writeFakeModel(gowa.dir())
  try {
    fs.writeFileSync(path.join(gowa.dir(), 'gowa-model.json'), '{"format":"CANARY135CFG"}')
    const s = gowa.status()
    assert.strictEqual(s.installed, true)
    assert.strictEqual(s.error, 'Error')
    assert.ok(!JSON.stringify(s).includes('CANARY135CFG'))
    assert.ok(!JSON.stringify(s).includes('format must be'), 'raw config message must not reach status()')
  } finally { gowa.remove() }
})

test('gowa: benign code survives in lastRun.error; healthy run records ok with no error', async () => {
  try {
    gowa._setTestBackend(scripted(() => { throw codeErr('ECONNREFUSED', 'CANARY135WC') }))
    await assert.rejects(gowa.systemOne(gowaQ))
    assert.strictEqual(gowa.status().lastRun.error, 'ECONNREFUSED')
    assert.ok(!JSON.stringify(gowa.status()).includes('CANARY135WC'))

    gowa._setTestBackend(scripted(() => 0))
    await gowa.systemOne(gowaQ)
    const s = gowa.status()
    assert.strictEqual(s.lastRun.ok, true)
    assert.ok(!('error' in s.lastRun), 'healthy lastRun carries no error field')
  } finally { gowa._setTestBackend(null); gowa.unload() }
})
