"use strict"
// Item33 driver (spawned by test/file_modes.test.js): exercise every Table A
// writer (backlog item 33, Polar census d7d5dc44e2c7) in a scratch DATA_DIR.
// argv[2]=DATA, argv[3]=SRC dir; argv[4]='block-sqlite' sabotages
// better-sqlite3 so memory.js takes the JSON fallback (and OPENLEX_FTS=scan
// in the env makes connectors/fts.js take its ScanIndex).
// The umask is pinned to the permissive desktop default 022 so the stat
// asserts prove explicit modes, not a tight runner umask.
const fs = require('fs')
const path = require('path')
const http = require('http')
process.umask(0o022)
const DATA = process.argv[2]
const SRC = process.argv[3]
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'
if (process.argv[4] === 'block-sqlite') {
  const Module = require('module')
  const orig = Module._load
  Module._load = function (req, ...a) { if (req === 'better-sqlite3') throw new Error('blocked for fallback probe'); return orig.call(this, req, ...a) }
}
const R = (p) => path.join(SRC, p)
const log = []
async function step(name, fn, required = true) {
  try { await fn(); log.push({ step: name, ok: true, required }) }
  catch (e) { log.push({ step: name, ok: false, required, error: String(e && e.message).slice(0, 200) }) }
}
const LEASE = `LEASE AGREEMENT

This lease is made between Acme Properties GmbH (the Landlord) and Beta Consulting Ltd (the Tenant).

Section 1 Premises
The Landlord lets to the Tenant the office premises at Ringstrasse 1, Vienna.

Section 2 Term
The lease commences on 1 March 2027 and runs for five years.

Section 3 Rent
The monthly rent is EUR 4,500, payable in advance by the fifth working day of each month.

Section 7 Termination
The Landlord may terminate this lease at any time without cause by giving 14 days written notice.

Section 12 Governing law
This lease is governed by Austrian law.`
const REPLY = {
  summary: { what: 'Office lease for premises in Vienna.', parties: [{ name: 'Acme Properties GmbH', role: 'landlord' }], purpose: 'Lease of office premises.' },
  key_terms: [{ term: 'Rent', value: 'EUR 4,500 per month', quote: 'The monthly rent is EUR 4,500', location: 'Section 3' }],
  dates: [{ date: '2027-03-01', when: '1 March 2027', what: 'Lease commences', importance: 'high', quote: 'The lease commences on 1 March 2027', location: 'Section 2' }],
  obligations: [{ party: 'Tenant', duty: 'Pay the monthly rent in advance.', quote: 'The monthly rent is EUR 4,500, payable in advance', location: 'Section 3' }],
  risks: [],
  clauses: [{ title: 'Termination', level: 'medium', quote: 'may terminate this lease at any time without cause', location: 'Section 7' }],
  glossary: [],
}
;(async () => {
  // fake model (loopback, in-child): plan steps for GOAL:, analysis JSON for analyse prompts
  const fake = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let prompt = ''
      try { prompt = JSON.parse(raw).messages.map((m) => m.content).join('\n') } catch { /* keep empty */ }
      let content = '[]'
      if (prompt.includes('GOAL:')) content = JSON.stringify([{ id: 's1', kind: 'chronology', title: 'Timeline' }, { id: 's2', kind: 'checkpoint', title: 'Scope', args: { question: 'Go on?' } }])
      else if (prompt.includes('Analyse this document') || prompt.includes('Analyze this document')) content = JSON.stringify(REPLY)
      else if (prompt.includes('CHECK THE SUGGESTED FIXES')) content = '[{"i":0,"verdict":"ok"}]'
      const body = JSON.parse(raw || '{}')
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`)
        return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
  })
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require(R('providers/settings'))
  await step('providers settings.update', () => {
    settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-test', nativeTools: false } })
    settings.update({ active: 'openai' })
  })
  await step('policy allow-list', () => require(R('policy')).setRule(null, { mode: 'allow-list', providers: ['openai'] }))
  await step('redaction check off (own tests cover it)', () => require(R('redaction_check')).setCheck(false))
  await step('workspace setBase', () => require(R('workspace')).setBase(path.join(DATA, 'workspace')))
  await step('harness setUserSection openlex.json', () => require(R('harness')).setUserSection('judge', { answers: false }))
  await step('session append+trim', () => {
    const { Session } = require(R('session'))
    const s = new Session('probe-session')
    for (let i = 0; i < 105; i++) s.append(`CANARYUSER ${i}`, `CANARYASST ${i}`, { matterId: 'm-probe' })
  })
  await step('memory DocMemory', () => {
    const { DocMemory } = require(R('memory'))
    const m = new DocMemory('probe-doc')
    m.addFact('Acme GmbH', 'CANARY fact', 'S1'); m.addTerm('LLC', 'limited liability'); m.registerSuggestion({ id: 'sug1', summary: 'CANARY suggestion', anchor: {} }); m.close()
  })
  await step('turndump logTool+logTurn (each as first writer)', () => {
    const t = require(R('turndump'))
    t.logTool('probe', { a: 1 }) // creates the file via the logTool append
    try { fs.unlinkSync(t.FILE) } catch { /* not created */ }
    t.logTurn({ phase: 'writing', toolArgs: { probe: 'CANARY' } }) // recreates via the logTurn append
  })
  let attId = null
  await step('attachments.add', async () => {
    const a = await require(R('attachments')).add({ name: 'probe.txt', buffer: Buffer.from('CANARY attachment body text for the mode probe. '.repeat(4)), ocr: false })
    attId = a.id
  })
  await step('draft.create from attachment', async () => { await require(R('draft')).create({ attachments: [attId], instruction: '' }) })
  await step('lists.create', () => require(R('lists')).create({ title: 'probe list', items: [{ text: 'CANARY item' }] }))
  await step('monitors.create', () => require(R('monitors')).create({ title: 'CANARY monitor', source: { type: 'page', url: 'http://127.0.0.1:1/canary' } }))
  await step('monitors.markRead(all)', () => require(R('monitors')).markRead('all'))
  await step('chain.append', () => require(R('chain')).append(path.join(DATA, 'chain', 'probe.jsonl'), { msg: 'CANARY chain entry' }))
  await step('grid.create', () => require(R('grid')).create({ title: 'CANARY grid', columns: [] }))
  await step('investigate.finish empty job', async () => { await require(R('investigate')).finish({ id: 'batch_probe', files: [], options: { question: 'probe?' }, matterId: null }) })
  await step('diligence.finish empty job', async () => { await require(R('diligence')).finish({ id: 'batch_probe', files: [], options: {}, matterId: null }) })
  await step('fts open+replace+append', () => {
    const base = path.join(DATA, 'law-data', 'probe', 'index')
    const fts = require(R('connectors/fts')).open(base)
    if (process.env.OPENLEX_FTS === 'scan') {
      fts.append([{ id: '2', title: 'Probe2', body: 'CANARY second body', meta: {} }]) // ScanIndex: append creates the file
      try { fs.unlinkSync(`${base}.jsonl`) } catch { /* not created */ }
    }
    fts.replace([{ id: '1', title: 'Probe', body: 'CANARY body text about Gewaehrleistung', meta: {} }]) // ScanIndex: _write recreates it
    if (process.env.OPENLEX_FTS !== 'scan') fts.append([{ id: '2', title: 'Probe2', body: 'CANARY second body', meta: {} }])
    fts.close()
  })
  await step('batch.start with stub runner', async () => {
    const batch = require(R('batch'))
    batch.setRunner(async () => ({ analyses: [{ id: 'an_probe', stats: { high: 0, medium: 0, low: 0 }, risks: [] }] }))
    await batch.start({ attachments: [attId], kind: 'analyse', confirmed: true })
    await new Promise((r) => setTimeout(r, 700))
  })
  await step('plan.propose via fake model', async () => { await require(R('plan')).propose({ goal: 'probe goal', documents: [] }) })
  await step('analysis.runAnalyse text via fake model', async () => {
    const an = require(R('analysis'))
    an.setLawSources({ local: async () => [], web: async () => [] })
    await an.runAnalyse({ text: LEASE, name: 'lease.txt', sources: { local: async () => [], web: async () => [] } })
  })
  // browser-profile (web/browser.js mkdir 0700) is deliberately not driven
  // here: reaching its mkdir requires launching a real Chromium, whose
  // process/thread load destabilised the parallel suite (measured SIGABRT
  // thread exhaustion in unrelated test files). The mkdir mode is the same
  // one-line pattern as every other store dir; Chromium creates the files
  // inside the profile itself, behind the 0700 directory.
  fake.close()
  const tree = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name)
      const st = fs.statSync(p)
      tree.push({ path: path.relative(DATA, p), type: e.isDirectory() ? 'dir' : 'file', mode: (st.mode & 0o777).toString(8).padStart(3, '0') })
      if (e.isDirectory()) walk(p)
    }
  }
  walk(DATA)
  console.log(JSON.stringify({ umask: process.umask().toString(8), steps: log, rootMode: (fs.statSync(DATA).mode & 0o777).toString(8).padStart(3, '0'), tree }))
  process.exit(0)
})().catch((e) => { console.error('FATAL', e); process.exit(1) })
