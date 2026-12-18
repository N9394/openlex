"use strict"
/**
 * Secret canary sweep: a key planted in the environment must not reach disk
 * anywhere the product writes (data dir, workspace, exported files, logs).
 *
 *   node --test test/secret_canary.test.js
 *
 * Fake model server; no real keys.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-canary-'))
const WS = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-canary-ws-'))
const CANARY = 'sk-canary-7f3d9b1e5a2c4d6f8a0b'
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = CANARY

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
    if (prompt.includes('FAIL_ME')) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream exploded' } }))
      return
    }
    const reply = prompt.includes('CHECK THE SUGGESTED FIXES') ? '[]' : JSON.stringify(ANALYSIS_REPLY)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }))
  })
})

/** Every file under root whose bytes contain the canary. */
function scan(root) {
  const hits = []
  const walk = (p) => {
    let st
    try { st = fs.statSync(p) } catch { return }
    if (st.isDirectory()) { for (const n of fs.readdirSync(p)) walk(path.join(p, n)); return }
    if (st.isFile() && fs.readFileSync(p).includes(CANARY)) hits.push(p)
  }
  walk(root)
  return hits
}

let matterId
test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-test' } })
  settings.update({ active: 'openai' })
  require('../src/policy').setRule(null, { mode: 'allow-list', providers: ['openai'] })
  require('../src/workspace').setBase(WS)
  matterId = require('../src/matters').create({ title: 'Canary matter', number: 'CAN-1' }).id
})
test.after(() => {
  fake.close()
  fs.rmSync(DATA, { recursive: true, force: true })
  fs.rmSync(WS, { recursive: true, force: true })
})

test('a planted key never reaches disk across chat, analysis, batch, session, attachment and export', async () => {
  const policy = require('../src/policy')
  const llm = require('../src/llm')

  // a cloud chat with the key in the Authorization header
  const answer = await policy.withMatter(matterId, () => llm.chat([{ role: 'user', content: 'Say hello.' }]))
  assert.ok(answer)

  // a failing call: neither the thrown error nor the audit line may carry the key
  let failure = null
  try { await policy.withMatter(matterId, () => llm.chat([{ role: 'user', content: 'FAIL_ME' }])) } catch (e) { failure = e }
  assert.ok(failure, 'the fake server fails this call')
  assert.ok(!String(failure.message).includes(CANARY))

  // analysis on a real document + its exports
  const docs = path.join(WS, 'docs')
  fs.mkdirSync(docs, { recursive: true })
  fs.writeFileSync(path.join(docs, 'lease.txt'), LEASE)
  require('../src/library').addFolder(docs, matterId)
  const an = require('../src/analysis')
  const sources = { local: async () => [], web: async () => [] }
  const run = await policy.withMatter(matterId, () => an.runAnalyse({ matterId, file: 'lease.txt', sources }))
  const a = run.analyses[0]
  const md = an.exportAnalysis(a.id, 'md')
  an.exportAnalysis(a.id, 'csv')
  assert.ok(fs.existsSync(md.file), 'the analysis export was written')

  // attachment and conversation stores
  const att = await require('../src/attachments').add({ name: 'one.txt', buffer: Buffer.from(LEASE), matterId })
  assert.ok(att.id)
  new (require('../src/session').Session)('app:canary:x').append('What is the rent?', 'EUR 4,500.', { matterId, client: 'app' })

  // batch job file + adopted analysis (one redaction check covers the run)
  const check = require('../src/redaction_check')
  const rc = await check.prepare({ matterId, items: [{ name: 'lease.txt', text: LEASE }] })
  check.confirm(rc.id, {})
  const batch = require('../src/batch')
  batch.setRunner(async () => ({ analyses: [{ id: a.id, stats: { high: 1, medium: 0, low: 0 } }] }))
  const b = await batch.start({ files: [path.join(docs, 'lease.txt')], matterId, redactionCheck: rc.id })
  await batch.settle(b.id)
  batch.setRunner(null)
  const job = batch.get(b.id)
  assert.ok(job && job.files[0].analysisId, 'the batch job file was written and adopted the analysis')
  assert.ok(fs.existsSync(path.join(DATA, 'audit', 'llm-calls.jsonl')), 'the audit log was written')

  // the AI record export (reads the audit and activity logs into a file)
  const rec = require('../src/record').exportRecord({ matterId, format: 'md' })
  assert.ok(fs.existsSync(rec.file), 'the AI record export was written')

  const hits = [...scan(DATA), ...scan(WS)]
  assert.deepStrictEqual(hits, [], `the key reached disk in: ${hits.join(', ')}`)

  // the scanner is not vacuous
  const planted = path.join(DATA, 'planted-canary.txt')
  fs.writeFileSync(planted, `prefix ${CANARY} suffix`)
  assert.deepStrictEqual(scan(DATA), [planted])
  fs.rmSync(planted)
})
