"use strict"
/**
 * Restore drill: copy the data dir and the workspace to a new root, delete
 * the original, and read everything back as a new machine would. Stored
 * paths must resolve inside the new roots, and a data-dir-only restore must
 * be reported incomplete with the missing root named.
 *
 *   node --test test/restore_drill.test.js
 *
 * Fake model server; no real keys.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { execFileSync } = require('child_process')

const ROOT_A = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-restore-a-'))
const DATA_A = path.join(ROOT_A, 'data')
const WS_A = path.join(ROOT_A, 'ws')
process.env.LEXVAULT_DATA_DIR = DATA_A
process.env.OPENLEX_WORKSPACE = WS_A
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

const LEASE = `LEASE AGREEMENT

Between Acme Properties GmbH (the Landlord) and Beta Consulting Ltd (the Tenant).

§ 3 Rent
The monthly rent is EUR 4,500, payable in advance.

§ 9 Liability
The Tenant shall be liable without limitation for all damage to the premises.`

const ANALYSIS_REPLY = {
  summary: { what: 'Office lease.', parties: [{ name: 'Acme Properties GmbH', role: 'landlord' }, { name: 'Beta Consulting Ltd', role: 'tenant' }], purpose: 'Lease of office premises.' },
  key_terms: [],
  dates: [],
  obligations: [{ party: 'Tenant', duty: 'Pay the rent.', quote: 'The monthly rent is EUR 4,500', location: '§ 3' }],
  risks: [{ title: 'Unlimited liability', level: 'high', why: 'The tenant carries all damage.', fix: 'Cap the liability.', law_query: '', quote: 'The Tenant shall be liable without limitation', location: '§ 9' }],
  clauses: [],
}

const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    let prompt = ''
    try { prompt = JSON.parse(raw).messages.map((m) => m.content).join('\n') } catch { prompt = '' }
    const reply = prompt.includes('CHECK THE SUGGESTED FIXES') ? '[]' : JSON.stringify(ANALYSIS_REPLY)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }))
  })
})

let matters, session, batch, an, matterId, analysisId, batchId, exportBefore, mattersBefore, sessionsBefore, ROOT_B
test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-test' } })
  settings.update({ active: 'openai' })
  const policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  require('../src/workspace').setBase(WS_A)
  matters = require('../src/matters')
  session = require('../src/session')
  batch = require('../src/batch')
  an = require('../src/analysis')
  matterId = matters.create({ title: 'Restore matter', number: 'R-1' }).id

  const docs = path.join(WS_A, 'docs')
  fs.mkdirSync(docs, { recursive: true })
  fs.writeFileSync(path.join(docs, 'lease.txt'), LEASE)
  require('../src/library').addFolder(docs, matterId)
  new (session.Session)('app:restore:x').append('What is the rent?', 'EUR 4,500.', { matterId, client: 'app' })

  const sources = { local: async () => [], web: async () => [] }
  const run = await policy.withMatter(matterId, () => an.runAnalyse({ matterId, file: 'lease.txt', sources }))
  analysisId = run.analyses[0].id
  exportBefore = an.exportAnalysis(analysisId, 'md').data

  const check = require('../src/redaction_check')
  const rc = await check.prepare({ matterId, items: [{ name: 'lease.txt', text: LEASE }] })
  check.confirm(rc.id, {})
  batch.setRunner(async () => ({ analyses: [{ id: analysisId, stats: { high: 1, medium: 0, low: 0 } }] }))
  const b = await batch.start({ files: [path.join(docs, 'lease.txt')], matterId, redactionCheck: rc.id })
  batchId = b.id
  await batch.settle(batchId)
  batch.setRunner(null)

  mattersBefore = matters.list({ includeClosed: true }).length
  sessionsBefore = session.list({ all: true, limit: 10000 }).length
})
test.after(() => {
  fake.close()
  fs.rmSync(ROOT_A, { recursive: true, force: true })
  if (ROOT_B) fs.rmSync(ROOT_B, { recursive: true, force: true })
})

const envFor = (root, wsName = 'ws') => ({
  ...process.env,
  LEXVAULT_DATA_DIR: path.join(root, 'data'),
  OPENLEX_WORKSPACE: path.join(root, wsName),
  RESTORE_AN_ID: analysisId || '',
})
const drill = (env) => {
  try {
    return JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'restore-drill.js'), '--json'], { env, encoding: 'utf8' }))
  } catch (e) {
    if (!String(e.stdout || '').trim()) throw new Error(`restore-drill produced no output: ${String(e.stderr || e.message).slice(0, 500)}`)
    return JSON.parse(e.stdout)
  }
}

test('a copied pair reads back on a new root: no dead paths, same counts and export bytes', () => {
  // The restore: copy both roots, remove the original.
  ROOT_B = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-restore-b-'))
  fs.cpSync(ROOT_A, ROOT_B, { recursive: true })
  fs.rmSync(ROOT_A, { recursive: true, force: true })

  const restored = drill(envFor(ROOT_B))
  assert.strictEqual(restored.ok, true, JSON.stringify(restored.deadPaths))
  assert.deepStrictEqual(restored.missing, [])
  assert.deepStrictEqual(restored.deadPaths, [])
  assert.strictEqual(restored.counts.matters, mattersBefore)
  assert.strictEqual(restored.counts.sessions, sessionsBefore)
  assert.strictEqual(restored.counts.batches, 1)
  assert.strictEqual(restored.counts.analyses, 1)

  // A data-dir-only restore is incomplete and names the missing root.
  const partial = drill(envFor(ROOT_B, 'not-restored'))
  assert.strictEqual(partial.ok, false)
  assert.deepStrictEqual(partial.missing, ['workspace'])

  // Read back in a child process, exactly like a freshly started app.
  const child = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'restore-drill-child.js')], { env: envFor(ROOT_B), encoding: 'utf8' }))
  assert.strictEqual(child.matters, mattersBefore)
  assert.strictEqual(child.sessions, sessionsBefore)
  assert.strictEqual(child.batch.id, batchId)
  assert.ok(child.batch.file.startsWith(path.join(ROOT_B, 'ws') + path.sep), child.batch.file)
  assert.strictEqual(child.batch.exists, true)
  assert.ok(child.analysis.docPath.startsWith(path.join(ROOT_B, 'ws') + path.sep), child.analysis.docPath)
  assert.strictEqual(child.analysis.docExists, true)
  assert.strictEqual(child.exportB64, exportBefore, 'the re-exported analysis is byte-identical')
})
