"use strict"
/**
 * Pre-read caller gate (agent.js runAction): the pre-read pass is only wired
 * in for edit/rewrite asks on documents too big for full injection, and the
 * planning request then carries the target clause verbatim. The block itself
 * is pinned in preread.test.js; this pins the caller's decision.
 *
 * Offline: a fake OpenAI-compatible server stands in for the model.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-preread-gate-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

const requests = []
const replies = []
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(raw) } catch { /* non-JSON probe */ }
    requests.push(body)
    const content = replies.length ? replies.shift() : 'Done.'
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`)
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
})

const PRE_READ_MARK = 'PRE-READ SECTIONS (verbatim — use these, do not re-fetch them):'
const PRE_READ_RULE = 'ALREADY pre-read verbatim in PRE-READ SECTIONS above'
const FM = 'Neither Party shall be liable for any failure or delay in performing its obligations under this Agreement if such failure or delay results from an event of Force Majeure.'
const FM_PAD = ' The affected Party shall notify the other Party in writing within five (5) Business Days of the onset of the event.'
const FM_SECTION = `Section 10. Force Majeure\n${FM}${FM_PAD}`
const FILLER = 'The parties acknowledge that this clause is boilerplate and carries no legal meaning. '
const GOVERNING = 'Section 999. Governing Law\nThis Agreement shall be governed by the laws of the Republic of Austria.'

/** A document of roughly targetChars, with the Force Majeure clause in the middle. */
function buildDoc(Document, targetChars) {
  const sections = []
  let total = FM_SECTION.length + GOVERNING.length
  let n = 0
  while (total < targetChars) {
    const s = `Section ${++n}. Boilerplate ${n}\n` + FILLER.repeat(16).slice(0, 1800)
    sections.push(s)
    total += s.length + 2
  }
  sections.splice(Math.floor(sections.length / 2), 0, FM_SECTION)
  sections.push(GOVERNING)
  return new Document(sections.join('\n\n'), 'preread-gate')
}

// One valid suggestion ends the run on the first model call (no hops, no
// write retry); the judge is switched off below so no second call follows.
const SUGGESTION_REPLY = JSON.stringify({
  tool: 'propose_suggestions',
  args: {
    suggestions: [{
      type: 'rephrase',
      severity: 'medium',
      summary: 'Extends the force majeure notice period.',
      anchor: { text: 'within five (5) Business Days of the onset of the event.' },
      proposed_text: 'The affected Party shall notify the other Party in writing within ten (10) Business Days of the onset of the event, stating its nature and expected duration.',
    }],
  },
})

let agent, docMod, policy

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'mistral-medium-latest' } })
  settings.update({ active: 'openai' })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ judge: { answers: false } }))
  agent = require('../src/agent')
  docMod = require('../src/doc')
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
})
test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

/** Run one action and return the system prompt of its planning request. */
async function planningPrompt(message, doc) {
  requests.length = 0
  replies.length = 0
  replies.push(SUGGESTION_REPLY)
  await policy.withMatter(null, () => agent.runAction({ doc, memory: null, session: null, summary: () => '' }, message, () => {}, {}))
  assert.ok(requests.length >= 1, 'the model was called')
  return requests[0].messages.find((m) => m.role === 'system').content
}

test('over the full-text limit, a rewrite ask carries the pre-read block into the planning request', async () => {
  const max = agent.fullTextMaxChars()
  const doc = buildDoc(docMod.Document, max + 4000)
  assert.ok(doc.text.length > max, `doc ${doc.text.length} > limit ${max}`)
  const system = await planningPrompt('please rewrite the force majeure clause', doc)
  assert.ok(system.includes(PRE_READ_MARK), 'pre-read block present')
  assert.ok(system.includes(PRE_READ_RULE), 'the use-the-pre-read rule is present')
  assert.ok(system.includes(FM), 'the target clause is verbatim in the planning prompt')
  assert.ok(!system.includes('FULL DOCUMENT TEXT'), 'a big document is not also fully injected')
})

test('under the full-text limit, the same ask gets the full document and no pre-read', async () => {
  const max = agent.fullTextMaxChars()
  const doc = buildDoc(docMod.Document, max - 4000)
  assert.ok(doc.text.length <= max, `doc ${doc.text.length} <= limit ${max}`)
  const system = await planningPrompt('please rewrite the force majeure clause', doc)
  assert.match(system, /FULL DOCUMENT TEXT/, 'small document injected in full')
  assert.ok(!system.includes(PRE_READ_MARK), 'pre-read is redundant and absent')
  assert.ok(!system.includes(PRE_READ_RULE), 'the model is not told it has pre-read text it never received')
})

test('a non-edit ask never gets the pre-read block, even on a big document', async () => {
  const max = agent.fullTextMaxChars()
  const doc = buildDoc(docMod.Document, max + 4000)
  const system = await planningPrompt('summarise the force majeure clause', doc)
  assert.ok(!system.includes(PRE_READ_MARK), 'no pre-read for a non-edit ask')
  assert.ok(!system.includes(PRE_READ_RULE), 'no pre-read rule for a non-edit ask')
  assert.ok(!system.includes('FULL DOCUMENT TEXT'), 'big document is not fully injected')
})
